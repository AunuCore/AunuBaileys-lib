import type { TypedBus } from '../bus/bus.js';
import { type SessionPort } from '../client/client.js';
import type { BinaryNode } from '../kernel/codec/index.js';
import type { PeerPreKeyBundle } from '../signal/provider.js';
import type { MentionFormat } from './content.js';
import type { DomainService } from './host.js';
import { type ContentInput, type HistorySyncNotificationInput, type ParsedMessage, type ViewOnceVersion } from './message-proto.js';
export interface StoredMessage {
    id: string;
    chatId: string;
    from: string;
    fromMe: boolean;
    content: ContentInput;
    timestamp: number;
    /**
     * Envelope preserved from the original send / receive, so a 1:1
     * retry-receipt re-send rebuilds the same wrapper instead of
     * degrading the message to a plain one (HB-533 addendum): the
     * stamped secret (a copy — never the caller's buffer), the
     * view-once wrapper version, and the AI label. Absent when the
     * original message carried none of them.
     */
    messageSecret?: Uint8Array;
    viewOnce?: ViewOnceVersion;
    aiLabel?: boolean;
    /** The message travelled inside the ephemeral (disappearing-message) wrapper (HB-697); preserved so a retry re-send rebuilds the same wrapper. */
    ephemeral?: boolean;
    /**
     * The secure-meta label is a stanza-level <biz> decision, not a
     * proto field. The outbound commit records the caller's option;
     * the inbound commit restores it from the parser, which recovers
     * it by inference — the label's only proto trace is the
     * messageSecret stamp it forces, so a stamped secret on a kind
     * that does not stamp for its own reasons reads as labelled
     * (kinds that stamp anyway — the biz-required kinds and the rich
     * tag card — are never inferred). Either way the retry re-send
     * replays the recorded label so the <biz> companion node is
     * rebuilt.
     */
    secureMetaServiceLabel?: boolean;
    /**
     * Outbound envelope decisions the retry re-send must replay
     * (HB-533 addendum 2): the LID-addressing allowance, the
     * legacy interactive shape, and the mention reconciliation
     * target are send-time options, not proto fields — without
     * persisting them the re-send rebuilt a different message
     * (a buttons send to a LID under the allowance hit the
     * address-held refusal permanently, a legacy shape came
     * back converted, kept mentions were reconciled). Absent
     * when the original send carried none of them.
     */
    allowLidWhenPnUnknown?: boolean;
    legacyInteractive?: boolean;
    mentionFormat?: MentionFormat;
    /** Fan-out decisions of the original send (HB-1057), replayed by a retry-receipt re-send so it reaches the same devices and status audience. */
    peerDevices?: string[];
    ownDevices?: string[];
    statusAudience?: string[];
    /** Status mentions of the original post (HB-1082), replayed so a re-send's stanza keeps its mentioned-users meta; the notices themselves fire only on the original post. */
    statusMentions?: string[];
    /** Receive-side only: this record is the durable commit point of a bot-only msmsg stanza (HB-931 facet 2) — the stanza carries no store content of its own, so this marker record is what a post-restart redelivery is recognised by. */
    botMsmsg?: boolean;
    /** Receive-side only (HB-1038): the stanza carried a bot msmsg payload beside its ciphertext whose decryption has not succeeded yet (secret transiently absent or rotated). The delivery receipt is withheld while this stands, and a redelivery retries the payload instead of being swallowed by dedup. Cleared when the payload decrypts and is announced. */
    botMsmsgPending?: boolean;
    /** Receive-side only (HB-1038 addendum 8): failed bot-payload opens spent against the pending payload this record flags, so the retry cap survives a restart exactly like the flag itself. Absent reads as zero spent; cleared with the flag. */
    botMsmsgPendingAttempts?: number;
    /** Receive-side only: this record is the durable commit point of a handled history-sync notification (HB-609 addendum 47) — the notification is not a chat message, so this marker record is what a post-restart redelivery is recognised by. */
    historySync?: boolean;
    /**
     * Receive-side only (HB-609 addendum 105): history-processor
     * refusals spent on this chunk, recorded on a refusal marker
     * record so the refusal cap survives a restart exactly like
     * botMsmsgPendingAttempts. Below the cap the marker is not a
     * commit — the redelivery re-offers the chunk to the
     * processor; at the cap the chunk is dead-lettered and
     * receipted closed. Absent on handled chunks (the handled
     * marker overwrites the refusal marker).
     */
    historyRefusals?: number;
    /**
     * Receive-side only (HB-698 addendum 47): this committed
     * record's announce (upsert/effects/hook) has not completed
     * yet. The commit writes it; the announce clears it. A
     * redelivery meeting it — above all after a process restart,
     * where the in-memory owe and commit-failure records are
     * gone — owes the announce from this durable marker instead
     * of receipting the stanza away unannounced.
     */
    announcePending?: boolean;
    /** Receive-side only (HB-1035 addendum 14): this record is the durable commit point of an app-state key share whose keys the core persisted — the share is not a chat message, so this marker record is what a post-restart redelivery is recognised by. */
    appStateSyncKeyShare?: boolean;
    /**
     * Receive-side only (HB-1013): the 1:1 peer's username as the
     * stanza itself carried it — the `username` attribute on an
     * inbound peer stanza, the `peer_recipient_username` attribute
     * on an own-device echo (where it names the RECIPIENT peer,
     * never ourselves). Absent when the stanza carried none, and
     * never present on a group record (see participantUsername).
     */
    remoteJidUsername?: string;
    /**
     * Receive-side only (HB-1013): a group/broadcast/channel
     * author's username from the stanza's `participant_username`
     * attribute. Absent when the stanza carried none.
     */
    participantUsername?: string;
    /**
     * The message is a group status post (HB-795 addenda
     * 87/89): outbound, the caller's content mark; inbound,
     * the stanza's `is_group_status` meta or the proto
     * wrapper/flag. Preserved so a redelivery's receipt keeps
     * the `status` class and a retry re-send rebuilds the
     * wrapper and meta.
     */
    groupStatus?: boolean;
}
export interface MessageStore {
    /**
     * Commit one record. A host store backed by a database may
     * answer asynchronously (HB-676 addendum 28): every pipeline
     * site awaits the result before dedup, receipt or announce,
     * so a rejected commit is a commit failure — never a receipt
     * for an uncommitted message.
     */
    upsert(chatId: string, message: StoredMessage): void | Promise<void>;
    /** Read one record; may answer asynchronously like upsert (HB-676 addendum 28). */
    get(chatId: string, id: string): StoredMessage | undefined | Promise<StoredMessage | undefined>;
    /**
     * The INBOUND record under an id, when the store keeps one
     * record per direction (HB-910): get() answers retry receipts
     * from the outbound record first, so a colliding inbound
     * record is shadowed there — the post-restart committed-check
     * must read the inbound side explicitly instead. Optional:
     * a host store without it falls back to get() (the old,
     * shadow-blind behaviour for colliding ids only).
     */
    getInbound?(chatId: string, id: string): StoredMessage | undefined | Promise<StoredMessage | undefined>;
}
export declare class MemoryMessageStore implements MessageStore {
    private readonly chats;
    upsert(chatId: string, message: StoredMessage): void;
    get(chatId: string, id: string): StoredMessage | undefined;
    /** The inbound record only — the committed-check reads this side explicitly (HB-910). */
    getInbound(chatId: string, id: string): StoredMessage | undefined;
}
export interface DeadLetterEntry {
    chatId: string;
    content: ContentInput;
    errorCode: string;
    attempts: number;
    at: number;
    /**
     * HB-609 addendum 142 (fix1471): the message id this
     * entry records, when the recording site knows it —
     * an inbound entry without it could not be
     * correlated with the message that later healed, so
     * the entry stood forever beside the committed
     * message. Outbound entries carry the send's id
     * when the caller supplied one.
     */
    id?: string;
    /**
     * HB-609 addendum 142 (fix1471): the inbound sender
     * (the group participant, or the 1:1 peer) whose
     * message this entry records. Present exactly on
     * inbound entries: it is what a healing commit
     * matches before retracting the entry, so an
     * outbound entry under a colliding id is never
     * retracted by an inbound commit.
     */
    participant?: string;
    /** HB-676 addendum 149: the failure verdict warned the frame may still have been delivered (a handoff bound expiry) — a host resending from this entry must expect a possible duplicate at the peer. */
    mayStillDeliver?: true;
}
/**
 * Stanza diagnostics riding a state-absent 1:1 decrypt
 * failure (production instrumentation, 2026-12-26): the
 * fix3535 participant_alt fallback did not heal the
 * production LID DM and the failure payload alone cannot
 * say whether the stanza carried no alternate-form claim,
 * carried one in a form the walk rejects, or named a slot
 * that proved absent too. `attrs` carries the whitelisted
 * addressing attrs verbatim (clean values only), `attrKeys`
 * every attr name the stanza carried (names only, so an
 * unrecorded claim spelling is still visible), and
 * `altOutcome` what the fallback walk did with the claim:
 * 'absent', 'rejected-form:<attr>', 'not-complementary:<attr>',
 * 'already-tried:<slot>', 'pin-gate-refused:<slot>' or
 * 'decrypt-failed:<code>:<slot>'. Always present on a
 * state-absent 1:1 verdict, bare stanza included: the
 * absence of any addressing attr is itself the evidence,
 * and withholding it made the production payload
 * indistinguishable from an instrumentation gap.
 */
export interface DecryptFailureDiagnostics {
    attrs: Record<string, string>;
    attrKeys: string[];
    altOutcome: string;
    encType?: string;
    senderPeerId: string;
}
export type MessagesEventMap = {
    'messages.upsert': {
        message: StoredMessage;
    };
    /**
     * One stanza could not be decrypted (or its plaintext
     * could not be read). `hidden` carries the verdict
     * candidate's mark (HB-1064 addendum 2, fix1285):
     * true for the recorded hidden-failure shape — a stanza typed
     * `reaction`, or an `<enc decrypt-fail="hide">` child —
     * the sender asked that the failure stay invisible, so
     * the host must not render a "message unavailable"
     * stub for it. The failure accounting (strikes,
     * escalation, retry receipt) is unchanged; only the
     * surface distinguishes it.
     */
    'messages.decrypt-failure': {
        chatId: string;
        id: string;
        code: string;
        hidden?: boolean;
        diagnostics?: DecryptFailureDiagnostics;
    };
    /**
     * Consecutive decrypt failures from one peer reached the escalation
     * threshold (O-1470-A). For a 1:1 chat the service acts on the
     * escalation itself at the same crossing: it rebuilds the peer
     * session via resetPeer and then publishes a retry receipt for the
     * crossing message (facet a). Recovery re-arms at every multiple
     * of the threshold, so a run that outlives one recovery attempt
     * gets another (HB-609 addendum 1). Group runs surface here only —
     * resetPeer preserves group sender-key state by contract, so it
     * cannot rebuild what a group failure lost, and the rebuild stays
     * the host's move there (spec Bagian 7).
     */
    'messages.decrypt-failure-escalation': {
        chatId: string;
        peerId: string;
        failures: number;
        code: string;
    };
    /**
     * The threshold-triggered session recovery of O-1470-A facet (a)
     * failed — the reset itself failed (for example
     * 'signal/reset-unsupported' on a store with no removal surface),
     * or the recovery bundle could not be built
     * ('messages/recovery-bundle-unavailable'): no retry receipt was
     * sent for that attempt, because a redelivery cannot be accepted
     * under a session that was not rebuilt, and a bundle failure must
     * never destroy the session that is still there. The failure is
     * reported here, never swallowed.
     */
    'messages.session-reset-failed': {
        chatId: string;
        peerId: string;
        code: string;
    };
    'messages.dead-letter': {
        entry: DeadLetterEntry;
    };
    /** The oldest dead-letter entry was evicted because the list is at its cap (HB-605): eviction is observable, never silent (resource-budget Bagian 4). */
    'messages.dead-letter-evicted': {
        entry: DeadLetterEntry;
    };
    /**
     * A dead-letter entry that had already been announced on
     * 'messages.dead-letter' was retracted by a retry-receipt
     * rollback (HB-614 addendum 9): the list and the event stream
     * stay consistent — a host that heard the first event and then
     * reads the list learns here why the entry is gone, instead of
     * chasing a ghost entry that never existed in the list it sees.
     */
    'messages.dead-letter-retracted': {
        entry: DeadLetterEntry;
    };
    'messages.receipt-failed': {
        chatId: string;
        id: string;
        code: string;
    };
    /**
     * A trusted-contact token issuance triggered by a 1:1 send
     * failed (HB-1069). Issuance is fire-and-forget beside the
     * send verdict — the send itself proceeded (with the
     * previously stored token attached, when one existed) —
     * so the failure surfaces here instead of being swallowed
     * or, worse, charged to the send.
     */
    'messages.tc-token-issuance-failed': {
        chatId: string;
        code: string;
    };
    /**
     * The store commit of a successfully decrypted inbound message
     * threw (HB-700): the message was NOT committed and got NO
     * receipt (invariant C — a receipt follows a commit), and the
     * failure is observable here instead of being swallowed by the
     * receive queue's catch-all, where it used to chain into decrypt
     * failures on redelivery and a reset of the healthy session.
     * The id is recorded, so a redelivery's decrypt failure (the
     * consumed ratchet key of this same message) is recognised and
     * never counted towards escalation either.
     */
    'messages.commit-failed': {
        chatId: string;
        id: string;
        code: string;
    };
    /**
     * The store commit of an outbound message threw AFTER its frame
     * had already left (HB-700 addendum 1): the message WAS delivered,
     * so it is not a dead letter — the send resolves with the sent
     * record and the commit gap is reported here instead.
     */
    'messages.commit-failed-after-send': {
        chatId: string;
        id: string;
        code: string;
    };
    /**
     * The server answered a committed outbound message with an
     * error ack (HB-1043): the frame flushed and the record
     * committed as sent, but the server rejected the message
     * (for example 463/479 or a rate limit), so no peer will
     * ever receive it and no retry receipt can follow. The
     * rejection is recorded as a dead letter and reported here
     * with the stanza's own error code when it carried one —
     * the send's earlier resolution stands (the commit waits
     * for the flush, never for the ack), but the failure is
     * observable instead of silent.
     */
    'messages.send-rejected': {
        chatId: string;
        id: string;
        code: string;
        stanzaCode?: string;
    };
    /**
     * The store lookup answering a 1:1 retry receipt threw (HB-703):
     * the receipt was not answered, the retry cap was NOT charged
     * (a store failure is not a peer's exhausted budget), and no
     * misleading 'retry-limit' follows from it.
     */
    'messages.retry-store-failed': {
        chatId: string;
        messageId: string;
        code: string;
    };
    /**
     * The store lookup inside readMessages threw for one id
     * (HB-703 addendum 1 / HB-760): that id was skipped, the rest
     * of the batch was still receipted, and the partial count was
     * returned — the throw no longer aborts the batch or escapes
     * to the caller as a raw store error.
     */
    'messages.read-store-failed': {
        chatId: string;
        id: string;
        code: string;
    };
    /**
     * An incoming stanza was dropped because its sender's receive
     * queue is at its depth cap (HB-742): the drop is observable
     * here, never silent — the server redelivers dropped stanzas
     * that were never receipted, so a transient flood loses
     * nothing permanently.
     */
    'messages.receive-queue-overflow': {
        chatId: string;
        id: string;
        code: string;
    };
    /**
     * An incoming retry receipt was dropped because its peer's
     * retry-receipt chain is at its depth cap (HB-885 addendum 1):
     * the drop is observable here, never silent — the peer re-asks
     * on its next decrypt failure, so a transient flood loses
     * nothing permanently, and a legitimate receipt from another
     * peer is never delayed behind this peer's backlog.
     */
    'messages.retry-receipt-overflow': {
        chatId: string;
        id: string;
        code: string;
    };
    'messages.lock-watchdog': {
        chatId: string;
        waitedMs: number;
    };
    /**
     * A per-chat lock whose holder outlived the abandon bound
     * (LOCK_ABANDON_MULTIPLE × the lock bound) without settling was
     * released so the chat is not wedged forever (observation K5,
     * run-1520). The abandoned send itself is not cancelled: if it
     * ever settles, its commit or dead-letter still lands exactly as
     * the HB-562 late-settle semantics promise — but it no longer
     * holds the chat hostage, and this event makes the release
     * observable instead of silent.
     */
    'messages.lock-abandoned': {
        chatId: string;
        heldMs: number;
    };
    /** A retry-receipt re-send of the sender-key distribution failed (inbound path; outbound failures throw to the send caller instead). */
    'messages.distribution-failed': {
        chatId: string;
        member: string;
        code: string;
    };
    /** A 1:1 retry receipt could not be answered: the message is not in the store, or the per-message re-send budget is exhausted. A group retry receipt whose distribution record is gone answers with 'distribution-record-missing' (HB-811) instead of vanishing in silence like it used to. */
    'messages.retry-not-found': {
        chatId: string;
        messageId: string;
        reason: 'not-in-store' | 'retry-limit' | 'distribution-record-missing';
    };
    /**
     * A peer's retry-receipt bundle-injection budget
     * (MAX_RETRY_BUNDLE_INJECTIONS) is exhausted and a fresh bundle
     * was refused (HB-614 addendum 7): the refusal is observable
     * here — the group branch used to surface only a misleading
     * 'distribution-failed' no-session, and the 1:1 branch only
     * 'retry-unresolvable', neither naming the spent budget. Emitted
     * once per exhaustion episode, not per refused receipt.
     */
    'messages.retry-bundle-budget-exhausted': {
        peerId: string;
    };
    /**
     * A 1:1 retry receipt could not be answered because we hold no
     * session for the peer and the receipt carried no usable session
     * bundle (HB-614): the re-send was NOT attempted, the retry cap
     * was NOT charged, no dead-letter was recorded, and the stored
     * message stays resendable — a later receipt carrying a bundle
     * (or a session rebuilt any other way) can still answer it.
     */
    'messages.retry-unresolvable': {
        chatId: string;
        messageId: string;
        peerId: string;
    };
    /**
     * A linked-device notice reported a view-once message as
     * unavailable on the phone (D-1505-A): the notice's message key,
     * its sanitised timestamp when the stanza carried one, and the
     * sender's push name when the stanza carried one. Emitted for
     * every such notice, whether or not the opt-in resend is enabled.
     */
    'messages.view-once-unavailable': {
        key: {
            chatId: string;
            id: string;
            participant?: string;
        };
        timestamp?: number;
        pushName?: string;
    };
    /**
     * A peer bundle fetch for send-time session establishment
     * failed (HB-1056): the send falls back to the permanent
     * no-session verdict, and this event names the fetch as
     * the reason instead of leaving the host to guess why a
     * first send to a reachable peer dead-lettered.
     */
    'messages.bundle-fetch-failed': {
        chatId: string;
        peerId: string;
        code: string;
    };
    /**
     * One device of a per-device fan-out could not be encrypted
     * for (HB-1057): the stanza still left for the devices that
     * succeeded, and this event names the skipped device —
     * its copy recovers through the retry-receipt path.
     */
    'messages.fanout-failed': {
        chatId: string;
        device: string;
        code: string;
    };
};
export interface SendOptions {
    messageId?: string;
    messageSecret?: Uint8Array;
    /**
     * Internal: this send is a retry-receipt re-send replaying our
     * own stored outbound message at the peer's explicit request
     * (HB-910 addendum 1). The duplicate-id guard's
     * inbound-collision branch does not apply to it: the message
     * was already sent under this id once, so refusing it would
     * strand the peer's copy — the guard exists to stop the caller
     * minting a colliding send, not to block a requested replay
     * (HB-694 pins the re-send). Hosts must not set this.
     */
    retryResend?: boolean;
    peerBundle?: PeerPreKeyBundle;
    alternateAddress?: string;
    allowLidWhenPnUnknown?: boolean;
    viewOnce?: ViewOnceVersion;
    aiLabel?: boolean;
    /** Wraps the message in the ephemeral (disappearing-message) wrapper (HB-697). */
    ephemeral?: boolean;
    /**
     * Keep a legacy buttons/list shape verbatim (FIX303-EXT item 24):
     * the send path converts legacy interactive shapes to the native
     * interactive card by default; pass true to keep the legacy shape.
     */
    legacyInteractive?: boolean;
    /** Target form for reconciled mentions on this send ('pn' default; 'lid', or 'keep' to leave mentions untouched). */
    mentionFormat?: MentionFormat;
    secureMetaServiceLabel?: boolean;
    /**
     * Group sends only: the member JIDs the sender-key distribution
     * must be encrypted for, one authenticated 1:1 stanza each. The
     * distribution is never broadcast to the group in the clear — a
     * group send without members is a structured error, not a
     * plaintext fallback.
     */
    groupMembers?: string[];
    /** Pre-key bundles for group members without an established 1:1 session, keyed by session peer id (sessionPeerIdFromJid(member)); bare peer-name keys (peerIdFromJid(member)) are still honoured (HB-1045). */
    groupPeerBundles?: Record<string, PeerPreKeyBundle>;
    /**
     * Device JIDs of the 1:1 peer's account to fan this send out
     * to (HB-1057): one `<participants>` entry per device, each
     * encrypted under that device's own session. Entries naming
     * another account are refused. When absent, the service's
     * device roster (noteDevices / the deviceRoster option)
     * supplies the list; with no roster the send keeps the
     * single-device shape addressed to the target as before.
     */
    peerDevices?: string[];
    /**
     * Our own other device JIDs to receive a deviceSentMessage
     * copy of this send (HB-1057), so the sent message appears
     * on our companion devices. Entries naming another account
     * are refused; the sending device itself is skipped. When
     * absent, the device roster supplies the list.
     */
    ownDevices?: string[];
    /**
     * Recipient JIDs for a status post (target
     * `status@broadcast`, HB-1057): the status stanza fans out
     * per recipient device through the same participants path
     * as a 1:1 send. A status send without an audience is
     * refused — there is nobody to encrypt for.
     */
    statusAudience?: string[];
    /**
     * Caller-allowed media hosts beyond the built-in
     * allowlist (HB-878 addendum 26): forwarded to the
     * proto encoder so media uploaded to a custom host
     * can be sent instead of refused as an invalid
     * locator. At most 64 hostnames.
     */
    allowedMediaHosts?: readonly string[];
    /**
     * Status posts only (HB-1082): user and group
     * addresses this status mentions. Mentioned users
     * join the status audience; a mentioned group
     * expands to its participants (the groupParticipants
     * service option) for the audience. The status
     * stanza carries the mentioned-users meta, and
     * every mentioned target receives its own
     * status-mention notice after the post lands.
     */
    statusMentions?: string[];
}
export interface MessagesServiceOptions {
    store?: MessageStore;
    /** Injectable sleep for retry backoff; tests pass an instant one. */
    sleep?: (ms: number) => Promise<void>;
    /** Per-chat lock bound in milliseconds (spec default 30 s). */
    lockTimeoutMs?: number;
    now?: () => number;
    /**
     * Initial cached value of the 'readreceipts' privacy setting, when
     * the host already knows it. The cache is kept current afterwards by
     * 'settings.update' events on the shared bus; until a value is known
     * the service behaves as if the setting were 'all'.
     */
    readReceiptsPrivacy?: string;
    /**
     * Host-supplied bot message secret resolver (D-1457-A): when it
     * returns the 32-byte secret for an incoming stanza, an `msmsg`
     * bot payload on that stanza is decrypted and surfaced as the
     * 'messages.meta-ai' service event. When it returns undefined (or
     * is not configured), msmsg payloads are left untouched — the key
     * material lives with the host, never in this service.
     */
    botMessageSecret?: (info: {
        chatId: string;
        id: string;
        sender: string;
    }) => Uint8Array | undefined | Promise<Uint8Array | undefined>;
    /**
     * Opt-in resend for unavailable view-once messages (D-1505-A).
     * Default: false — view-once-unavailable notices are surfaced as
     * the 'messages.view-once-unavailable' event only. When true, each
     * such notice additionally asks the phone to send the message
     * again via the tree's recorded retry-receipt shape.
     */
    viewOnceResend?: boolean;
    /**
     * Optional history-sync processor (Batch J): when supplied, an
     * incoming protocol message carrying a history-sync notification
     * is routed to it INSTEAD of being committed as an ordinary chat
     * message. Declared structurally here — the concrete service
     * lives in history-pipeline.ts — so this service gains no new
     * module dependency. When it is not supplied, the receive path
     * behaves exactly as before (the notification content commits
     * like any other content).
     */
    historySyncProcessor?: {
        handleNotification(input: {
            notification: HistorySyncNotificationInput;
            fromMe: boolean;
        }): Promise<boolean>;
    };
    /**
     * Host-supplied device roster (HB-1057): answers the device
     * JIDs of one account (a peer's, or our own) for per-device
     * fan-out. Consulted when a send names no explicit device
     * list and the service's noted roster (noteDevices) holds
     * none. A failing or malformed answer degrades to the
     * single-device send, never a raw escape.
     */
    deviceRoster?: (jid: string) => string[] | undefined | Promise<string[] | undefined>;
    /**
     * Host-supplied group participant list (HB-1082):
     * answers the member JIDs of one group, used to
     * expand a mentioned group into a status post's
     * audience and to address its status-mention
     * notice. An undefined answer expands to nobody;
     * a failing, hanging or malformed answer fails
     * the send with the lookup's own structured code
     * (addendum 1) instead of silently emptying the
     * audience.
     */
    groupParticipants?: (groupJid: string) => string[] | undefined | Promise<string[] | undefined>;
}
/** Generate one message id: 16 random bytes as upper-case hex (this layer's own generator). */
export declare const generateMessageId: () => string;
/**
 * Build the <biz> companion node (D-1767-A enriched form): the bare
 * attribute node this tree used to send left interactive stanzas
 * accepted-but-unrendered on the recipient. The recorded enriched
 * shape always carries a <quality_control> child (a fresh 20-byte
 * hex decision id, decision_source 'df'); a named-flow interactive
 * carries an <interactive> child at v2 with the flow name, a generic
 * interactive one at v9 named 'mixed', a list a <list> child at v2
 * named 'product_list', and a review_and_pay / payment_info button
 * stamps the flow name onto the biz node itself as native_flow_name
 * (review_and_pay maps to 'order_details').
 */
export declare const buildBizCompanionNode: (content: ContentInput, privacyModeTs: string) => BinaryNode;
/**
 * The HB-973 gate, shared with the other generate surfaces that
 * encode content without passing through send() (HB-973 addendum
 * 3: channel status posting). Exported for those in-tree callers;
 * relay paths deliberately never call it.
 */
export declare const assertSendableMedia: (content: ContentInput) => void;
/**
 * The bare peer name for a JID: its user part, device-stripped.
 * This is the cross-form bookkeeping identity (dedup keys, lock
 * forms, queue keys, retry budgets): every spelling of one peer
 * account — bare, device form, linked alternate — names the same
 * account there, and splitting those keys per device would break
 * the cross-form guarantees of HB-556 addendum 4, HB-627
 * addendum 6 and HB-1042. Session addressing does NOT use this
 * form; see sessionPeerIdFromJid (HB-1045).
 */
export declare const peerIdFromJid: (jid: string) => string;
/**
 * The signal session peer id for a JID (HB-1045): `name.device`,
 * preserving the device the bare peer name strips. Every device
 * of a peer holds its own identity and session, and the provider
 * keys sessions and identity pins per `name.device` — deriving
 * the bare name here collapsed a companion device's pre-key
 * message into the primary device's slot, where the trust check
 * refused it, the failure counter escalated, and the recovery
 * reset deleted the healthy primary session; the companion then
 * pinned and the primary was refused in turn, so no session
 * survived while both devices were active. The bare JID form is
 * the primary device (`name.0`).
 */
export declare const sessionPeerIdFromJid: (jid: string) => string;
export declare class MessagesService implements DomainService {
    readonly name = "messages";
    /**
     * Optional hook invoked after a received message is committed (and
     * after its receipt is on the wire). PollManager registers here to
     * ingest encrypted votes. Hook failures are isolated: they never break
     * the receive pipeline.
     */
    onContent: ((info: {
        message: StoredMessage;
        parsed: ParsedMessage;
    }) => void) | undefined;
    private readonly port;
    private readonly bus;
    private readonly store;
    private readonly portOnNode;
    private readonly portCredsFn;
    private readonly portSendNode;
    private readonly portSendNodeTracked;
    /** The port's iq query, snapshotted when offered (HB-1056): peer bundle fetches ride it. Absent on a port without query — session establishment then stays caller/receipt driven, exactly as before. */
    private readonly portQuery;
    /** Host device roster (HB-1057), snapshotted at construction like every other host callback. */
    private readonly deviceRosterFn;
    private readonly groupParticipantsFn;
    /** Device rosters noted through noteDevices (HB-1057), keyed by canonical peer name; bounded oldest-first. */
    private readonly deviceRosters;
    /** Peer slots whose last bundle fetch failed, with the failure time (HB-1056): the fetch is not retried inside the TTL. */
    private readonly bundleFetchFailures;
    /** The failure code behind each bundleFetchFailures TTL entry (HB-1056 addendum 3), so a suppressed fetch keeps its transient/permanent class. */
    private readonly bundleFetchFailureCodes;
    /** The server stanza code behind each bundleFetchFailures TTL entry (HB-1056 addendum 7, fix1294), so a suppressed iq/error fetch keeps the class its stanza code earned. */
    private readonly bundleFetchFailureStanzaCodes;
    /** Last absent-session alternate-form recovery attempt per sender/claimed pair, monotonic (production 2026-12-27); bounded oldest-first. */
    private readonly absentSessionRecoveryAt;
    /** Pairs with an absent-session recovery in flight, so concurrent stanzas naming one pair run it once. */
    private readonly absentSessionRecoveryInFlight;
    /** Monotonic stamps of recent absent-session recovery attempts, pruned to the last minute on each attempt. */
    private absentSessionRecoveryAttempts;
    /** HB-1035 addendum 14: optional core app-state ports (key-share intake + history-commit resync trigger), snapshotted like every other port slot. */
    private readonly portNoteAppStateSyncKeyShare;
    private readonly portNoteHistorySyncCommitted;
    /** HB-1035 addendum 26: the core's app-state key-request subscription, snapshotted like the other app-state ports. */
    private readonly portOnAppStateKeyRequest;
    /** HB-1069: the optional tc-token ports (attach-node read + issuance trigger), snapshotted like the other optional ports. Absent on a port without a token store — 1:1 sends then attach nothing, as before. */
    private readonly portBuildTcTokenNode;
    private readonly portIssueTcTokenIfNeeded;
    private readonly portIdentity;
    private readonly busOn;
    private readonly busEmit;
    private readonly serviceBusEmit;
    private readonly storeUpsertFn;
    private readonly storeGetFn;
    private readonly storeGetInboundFn;
    private readonly signal;
    /**
     * Whether the host provider really implements peerSessionInfo
     * (HB-1039 addendum 1): the adopted stand-in answers undefined
     * either way, and the alternate-form fallback gate must tell
     * "the provider cannot introspect" from "no session stored" —
     * only the second is evidence about a fallback slot.
     */
    private readonly peerSessionInfoAvailable;
    private readonly sleep;
    private readonly lockTimeoutMs;
    private readonly lockAbandonMs;
    private readonly now;
    /**
     * Second retention tier for the bounded bookkeeping maps below
     * (HB-825, HB-826, HB-609 addendum 9, HB-614 addendum 10): a
     * capacity eviction from a primary map lands here instead of
     * vanishing, and every read consults both tiers, so a flood of
     * newer entries can no longer reset a retry cap, a bundle
     * budget, an escalation strike count, a parse-failure record or
     * a dedup key merely by outnumbering it. Each tier keeps its own
     * cap, so the total bound per collection is twice its documented
     * cap (invariant A) — eviction still happens, one tier later.
     */
    private readonly dedupEvicted;
    private readonly dedup;
    private readonly deadLetterList;
    /** HB-795 addendum 82: per-entry byte charge and the running aggregate the byte budget judges. */
    private readonly deadLetterEntryBytes;
    private deadLetterBytesTotal;
    /**
     * HB-1043 addendum 5: second retention tiers for the three
     * ack tables below, the HB-825 mirror pattern — a capacity
     * eviction lands here instead of vanishing, and every read
     * consults both tiers. Eviction from these tables is not
     * benign (a parked rejection lost mid-commit reads as a
     * false send success, a lost surfaced mark dead-letters
     * twice, a lost distribution tracking leaves a member
     * recorded as supplied), so a flood must outnumber both
     * tiers before any of those verdicts can be forgotten.
     */
    private readonly pendingAckRejectionsEvicted;
    /** Error acks parked before their outbound commit landed (HB-1043): the ack handler parks first, then looks the record up, so a commit racing the ack either finds the parked rejection or leaves a record the lookup finds. Keyed by structured chat+id, one entry per address form. Addendum 5: only ids whose commit is in flight park (see ackCommitInFlight), so acks naming ids this service never sent cannot flood the table. */
    private readonly pendingAckRejections;
    private readonly surfacedAckRejectionsEvicted;
    /** Rejections already surfaced as event + dead letter (HB-1043), so a repeated ack for the same message never records twice. */
    private readonly surfacedAckRejections;
    /**
     * HB-1043 addendum 5: chat+id keys whose outbound commit
     * is in flight (frame flush through the commit point's
     * parked-rejection consumption), held as per-send tokens
     * so a stale generation's settle can never unregister a
     * fresh send under the same key. An error ack parks only
     * for these ids — the only window where no committed
     * record exists yet for the ack handler's lookup to
     * find. Entries delete as their commits settle, so the
     * map is bounded by concurrent sends, never by ack
     * traffic.
     */
    private readonly ackCommitInFlight;
    private readonly ackFlushCountsEvicted;
    /**
     * Outbound flush counts per chat+id (HB-1043 addendum 4):
     * each flushed frame raises its key's count, and an ack
     * rejection is stamped with the count current when it
     * arrived — the frame index that keeps a parked rejection
     * from being charged to a later same-id frame. Addendum
     * 5: the count carries the same mirror tier as the
     * surfaced marks it stamps — an evicted count restamped
     * a repeated ack with frame 0, which no surviving
     * surfaced mark could retire.
     */
    private readonly ackFlushCounts;
    private readonly ackCleanFramesEvicted;
    /**
     * Highest flush count a clean ack has already accepted
     * per chat+id (HB-1043 addendum 28): an ack stanza
     * carries no frame identity, so an error ack is stamped
     * with the flush count current at arrival — when a
     * resend's frame already drew its clean ack, a late
     * error ack for the earlier frame was stamped with the
     * newer frame and surfaced as a false rejection of a
     * message the server accepted. A clean ack records the
     * count it accepted; an error ack stamped at or below
     * that count names a superseded frame and retires
     * instead of surfacing. Same two-tier retention as the
     * flush counts it is compared against.
     */
    private readonly ackCleanFrames;
    /**
     * Per-group holder-persist chains (HB-1044 addendum 6):
     * saves for one group run in snapshot order, so a slow
     * older save can never land after a newer one and
     * resurrect a holder the newer snapshot removed. Each
     * entry deletes itself when its chain drains.
     */
    private readonly holdersPersistChains;
    private readonly distributionAckTrackingEvicted;
    /** Distribution frames in flight, keyed by structured member+id (HB-1043 addendum 2): a distribution frame commits no record, so without this table its error ack found nothing to surface against and the member stayed recorded as supplied. Addendum 5: a clean ack retires its entry, so the table holds only distributions still awaiting a verdict. Addendum 23: the tiers are sized for the worst-case in-flight distribution (see MAX_DISTRIBUTION_ACK_TRACKING), not the shared ack cap. */
    private readonly distributionAckTracking;
    /**
     * Distribution frames an error ack already judged
     * (HB-1043 addendum 15), keyed like the tracking table:
     * the ack can land while the distribution send is
     * still in flight, before the caller writes the
     * delivery record — the tombstone lets the send's
     * resolve path tell "tracking retired by a clean ack"
     * from "tracking consumed by an error ack", so the
     * member is never recorded delivered under a chain
     * the server refused. Consumed at the resolve path.
     */
    private readonly distributionAckRejectedEvicted;
    private readonly distributionAckRejected;
    /**
     * The latest delivered distribution attempt per (group,
     * member device, chain) (HB-1043 addendum 53): an error
     * ack naming an attempt older than the recorded one is
     * stale — its member was re-served under the same chain
     * after that attempt flushed. Bounded like the tracking
     * tiers; eviction only forgets a long-settled attempt
     * order, falling back to the pre-addendum verdict.
     */
    private readonly latestDistributionAttempt;
    /** Monotonic distribution attempt sequence (HB-1043 addendum 53). */
    private distributionAttemptSeq;
    /** Content keys of commits whose bare-form mirror failed (HB-737 addendum 7), keyed by structured bare chat+id, so the duplicate-id guard stays able to judge a bare-form re-send the store cannot answer for. */
    private readonly mirrorFallbacks;
    /**
     * Per-stanza pinned attributes (HB-1004 addendum 63): the
     * enqueue gate and the handler each read attrs.from, so a
     * getter flipping between the two reads still split the
     * decision. Each attribute of one stanza object is read
     * exactly once for the whole pipeline; the WeakMap entry
     * dies with the stanza.
     */
    private readonly pinnedNodeAttrs;
    private readonly locks;
    /**
     * Per-sender receive queues (HB-540): stanzas from one sender are
     * handled strictly in arrival order, so a sender-key distribution
     * commits before a group ciphertext from the same sender decrypts.
     * Entries are deleted as soon as they drain; see MAX_RECEIVE_QUEUES
     * for the overflow rule.
     */
    private readonly receiveQueues;
    /** Shared chain for senders arriving while the queue map is at budget. */
    private overflowReceive;
    /**
     * Groups whose current sender-key distribution is known delivered,
     * per member peer id. Keyed by the sender-key id, the chain's
     * stable identity (the distribution bytes encode the chain's
     * running iteration since HB-1044, so the key id — not the
     * bytes — is what stays stable across sends). A group send
     * consults this before distributing: members already recorded are
     * skipped, members that failed are retried on the next send, and a
     * rotated chain (a new key id) invalidates the record so everyone
     * is re-supplied. The record doubles as the membership memory
     * for shrink detection (HB-1044): a recorded holder absent from
     * a send's member list triggers a sender-key rotation before
     * that send distributes.
     * `previousMembers` (HB-541 addendum 1) are members of the
     * previous chain who have not yet received the new one: after a
     * rotation they stay answerable to retry receipts, and each one
     * joins `members` only once its own re-send resolves. They are
     * never counted as holders of the new chain — claiming them in
     * `members` would make the next group send skip them, the
     * HB-541-main failure. A group send drops the field when it
     * re-supplies everyone (it rewrites the whole record).
     * `holderAccounts` (HB-1044 addendum 14) is the departure
     * baseline at account granularity, kept apart from the
     * prunable per-device `members`: pruning device forms past
     * the cap must not erase an account from the membership
     * memory the shrink check consults.
     */
    private readonly distributionDelivered;
    /**
     * Groups whose persisted holder snapshot (HB-1044 addendum
     * 1) this service instance has already consulted: the
     * snapshot hydrates the delivery record above on first
     * group use after a restart, so departure detection
     * compares against the holders recorded before the restart
     * instead of a fresh baseline. Bounded like the record map.
     */
    private readonly holdersHydrated;
    /** In-flight holder loads by group (HB-1044 addendum 9): concurrent callers share one load instead of reading the pre-await hydration mark as "no baseline". Entries settle with their load. */
    private readonly holdersHydrationInFlight;
    /**
     * Sender-key distributions currently in flight, counted per
     * group (HB-981, per-group since addendum 2): the
     * lock-abandon watchdog in send() consults this before
     * releasing a chat lock — a group send whose distribution
     * phase is still actively running must not lose its lock,
     * because the distribution's worst case (members × attempts ×
     * the provider's own operation bound) can legitimately exceed
     * the abandon horizon, and releasing the lock mid-distribution
     * lets the next send to the group interleave its frames ahead
     * of this one, breaking per-chat serialisation (invariant C).
     * The count is keyed by group: a service-global counter let
     * one group's distribution hold the abandon of an unrelated
     * stuck chat. Entries are deleted when their count reaches
     * zero, so the map is bounded by the distributions actually
     * running.
     */
    private readonly groupDistributionInFlight;
    private noteGroupDistributionStart;
    private noteGroupDistributionEnd;
    /** Whether a sender-key distribution for any of these address forms is in flight. */
    private groupDistributionInFlightFor;
    /**
     * 1:1 fan-out encrypt phases currently in flight, counted
     * per address form (HB-981 addendum 5): the abandon
     * watchdog re-armed only for group distributions, so a
     * fan-out encrypt that outlived the abandon horizon lost
     * its chat lock mid-encrypt — the next send to the chat
     * acquired the lock and its frame left first, reversing
     * per-chat order. The fan-out's awaits are bounded like
     * the distribution's (signalCall, the bundle fetch), so
     * the phase settles; entries are deleted at zero and the
     * map is bounded by the fan-outs actually running. The
     * count carries its generation, like the distribution
     * count above.
     */
    private readonly fanoutEncryptInFlight;
    /**
     * Lock-work progress counters per address form (batch
     * 3.0.29 regression repair): every bounded-phase
     * transition — a phase note starting or ending, one
     * roster member resolved, one device encrypted — bumps
     * the counter for the chat's forms. The abandon
     * watchdog re-arms only when the counter moved since
     * its last check (or a group distribution is in
     * flight, whose head await cannot transition until
     * it settles): a phase still in flight with no
     * transition across a whole horizon window is not
     * advancing, and re-arming on its mere presence let a
     * never-settling encrypt hold the lock through its
     * retry loop instead of abandoning at the K5 horizon.
     * Entries are dropped with the in-flight counts they
     * shadow (noteFanoutEncryptEnd / distribution end at
     * zero, dispose), so the map stays bounded by the
     * chats with work running.
     */
    private readonly lockWorkProgress;
    private noteLockWorkProgress;
    private lockWorkProgressFor;
    /**
     * Stanza-handoff bound expiries per address form: a
     * handoff that consumed its whole bound (the abandon
     * horizon itself) and expired into the retry loop is
     * not forward progress — its retry re-notes the phase
     * and the progress counter moves, but the send went
     * backward, not forward. The abandon watchdog credits
     * a window's progress only when no handoff bound
     * expired inside it, so a never-settling transport
     * abandons at the first horizon instead of riding
     * its retry cycle one credited window late (the
     * encrypt phases need no such mark: their bound is
     * thirty lock bounds, so a window with no transition
     * already abandons long before their expiry could
     * manufacture progress). Counts are monotonic per
     * form; the map is capped like its neighbours, and
     * an evicted form's count restarts at zero, which
     * can only mis-credit one window of one chat whose
     * handoffs expired a thousand chats ago.
     */
    private readonly handoffBoundExpiries;
    private noteHandoffBoundExpiry;
    /**
     * HB-981 addendum 10: an encrypt phase settling by
     * its signalCall bound expiry counts with the
     * handoff expiries — the retry re-entering the
     * phase moves the progress counter backward, not
     * forward, so the window it lands in earns neither
     * progress nor presence credit and the lock
     * abandons at that window, exactly as a handoff
     * expiry abandons. A phase settling inside its
     * bound (the 25-bound encrypt addendum 10 exists
     * for) bumps nothing.
     */
    private notePhaseBoundExpiry;
    /** Whether an error is a signalCall bound expiry (its verdict carries the bound as timeoutMs). */
    private isSignalBoundExpiry;
    private handoffBoundExpiriesFor;
    private noteFanoutEncryptStart;
    private noteFanoutEncryptEnd;
    /** Whether lock-holding work (a group distribution, or a bounded encrypt/handoff phase noted through noteFanoutEncryptStart — HB-981 addendum 7) for any of these address forms is in flight. */
    private lockWorkInFlightFor;
    /**
     * Per-message retry-receipt stamp counts (HB-609 addendum
     * 69), keyed peer slot + message id: the `<retry count>`
     * stamp rises by one per receipt issued for the same
     * message, capped at MAX_MESSAGE_RETRY_RESENDS. The stamp
     * used to be the peer's failure count (3, 6, 9...; the
     * load-phase family pinned at 1), so it never carried the
     * value 2 the answering peer's base-key guard snapshots on.
     * Bookkeeping only, bounded like its siblings.
     * HB-609 addendum 87: two-tier retention like the
     * sibling counters — a flood of a thousand newer series
     * used to evict a live series' stamp and reset it to
     * 1, delaying the answering peer's base-key snapshot
     * point and weakening stale-session detection.
     */
    private readonly retryReceiptStampsEvicted;
    private readonly retryReceiptStamps;
    /** Re-send counts for 1:1 retry receipts, keyed `${peerChat}:${messageId}`. */
    private readonly retryCountsEvicted;
    private readonly retryCounts;
    /**
     * Per-peer retry-receipt BUNDLE injection counts (HB-614
     * addendum 6), keyed by canonical peer id: injecting a bundle
     * rebuilds a session (X3DH + signature verify + store write),
     * so it carries its own budget, separate from the re-send cap
     * — a receipt the cap or the group gate will reject must not
     * be able to force unbounded session rebuilds.
     */
    private readonly retryBundleInjectionsEvicted;
    private readonly retryBundleInjections;
    /** Peers whose bundle-budget exhaustion was already announced (HB-614 addendum 7): one event per episode. */
    private readonly bundleBudgetExhaustedNotified;
    /**
     * Serial chains for retry-receipt handling, ONE PER PEER
     * (HB-614 addendum 5 + HB-885 addendum 1): the cap is charged
     * synchronously in the handler but refunded when the re-send
     * settles, so concurrent receipts for one peer raced charge
     * against refund and a blind snapshot restore left the counter
     * at N-1 after a burst of pre-send failures. Handling one
     * peer's receipts one at a time — with the 1:1 re-send awaited
     * inside the handler — makes every charge and its refund
     * atomic with respect to that peer's next receipt. The chain
     * used to be a single global one (HB-885 addendum 1): a flood
     * of retry receipts from one peer then parked every other
     * peer's legitimate receipt behind the whole backlog — at the
     * re-send cap's worst-case cost per receipt, a delay of
     * minutes for traffic that had nothing to do with the flood.
     * Entries are deleted as soon as they drain; see
     * MAX_RETRY_RECEIPT_CHAINS for the overflow rule.
     */
    private readonly retryReceiptChains;
    private readonly peerSessionResetsInFlight;
    /** Shared chain for peers arriving while the chain map is at budget (HB-885 addendum 1). */
    private overflowRetryChain;
    /**
     * Base-key snapshots for the retry-receipt collision guard
     * (HB-905), keyed `${peerChat}:${messageId}` like the retry
     * counter: the stored session's base key captured at
     * BASE_KEY_CHECK_RETRY, compared again at every higher count.
     * Bounded and short-lived — see the constants.
     * HB-609 addendum 87: two-tier retention like the
     * sibling counters — a flood of newer snapshots used
     * to evict the stale-session evidence before the
     * limit branch could spend it, so the stuck session
     * was never reset.
     */
    private readonly retryBaseKeySnapshotsEvicted;
    private readonly retryBaseKeySnapshots;
    /**
     * Dedup keys whose receipt actually left (HB-561): a committed
     * message whose receipt send failed is NOT in here, so a
     * redelivery of that message re-sends the receipt instead of being
     * swallowed by the dedup early-return. Same bound as the dedup map.
     */
    private readonly receipted;
    /**
     * Receipt handoffs in flight (HB-609 addendum 108): keys reserved by a sendReceipt whose handoff has not settled — a concurrent redelivery must not send a second receipt while the first is still unconfirmed.
     * HB-609 addendum 143 (fix1525): each reservation carries its own token — dispose clears the map, the restarted generation reserves the same keys again, and the dead generation's late settle used to delete the live reservation by key alone, framing a duplicate receipt while the live handoff was still unconfirmed. A settle now releases only the reservation its token still owns.
     */
    private readonly receiptedInFlight;
    /** Hist-sync receipt handoffs in flight (HB-609 addendum 108), the histSyncReceipted twin of receiptedInFlight, token-scoped like it (fix1525). */
    private readonly histSyncReceiptedInFlight;
    /** Retry stamps reserved by recovery receipts whose handoff has not settled (HB-609 addendum 108), counted beside the committed stamp so concurrent builds stamp distinct counts. */
    private readonly retryStampsInFlight;
    /** Load-phase recovery series that already dead-lettered at the re-send cap (HB-1038 addendum 10), so the cap verdict records once per message. */
    private readonly recoveryReceiptExhaustedEvicted;
    private readonly recoveryReceiptExhausted;
    /**
     * HB-1035 addendum 14 (facet 1): dedup keys whose hist_sync
     * receipt actually left — the HB-561 pattern for the second
     * receipt a committed history-sync message draws. A failed
     * hist_sync send leaves its keys unmarked, so a redelivery
     * re-sends it instead of the phone waiting forever on sync
     * progress this client already consumed.
     */
    private readonly histSyncReceipted;
    /**
     * HB-1035 addendum 14: dedup keys of history-sync messages
     * this process committed. The pre-decrypt dedup branch
     * cannot see the (encrypted) content kind, so this map is
     * how a redelivery there knows a hist_sync receipt may
     * still be owed. Bounded like the dedup map; an evicted
     * entry degrades to the durable-record branch.
     */
    private readonly historyCommittedKeys;
    /**
     * Bot payloads still pending per (chat, canonical sender,
     * id) (HB-1038 addendum 1). The durable flag rides the
     * store record, whose slot is keyed chat+id alone — in a
     * group, a participant reusing another's id overwrites
     * that record, so the flag alone cannot say WHOSE payload
     * pends: one participant's redelivery consumed and
     * cleared another's flag and the victim's payload was
     * receipted away unannounced. This sender-namespaced map
     * is the in-process authority; the durable flag still
     * covers a restart, but only behind the sender-match
     * gate in retryPendingBotMsmsg. Bounded oldest-first
     * (invariant A): an evicted entry degrades to the
     * sender-gated durable flag.
     */
    private readonly botPendingSenders;
    /**
     * Failed bot msmsg opens per pending payload (HB-1038
     * addendum 8), keyed like botPendingSenders. Two-tier
     * retention like the sibling counters — a flood of
     * newer payloads must not evict a live payload's spent
     * attempts and restart its cap. The durable record's
     * botMsmsgPendingAttempts floors this count across a
     * restart.
     */
    private readonly botMsmsgFailedAttemptsEvicted;
    private readonly botMsmsgFailedAttempts;
    /**
     * History-processor refusals spent per chunk (HB-609
     * addendum 105), keyed by the never-committed record
     * key. Two-tier retention like the bot-pending counter
     * above; the refusal marker record's historyRefusals
     * floors this count across a restart.
     */
    private readonly historyRefusalsEvicted;
    private readonly historyRefusals;
    /**
     * Primary-commit failures spent per message (HB-609
     * addendum 145, fix1655), keyed by the never-committed
     * record key. Two-tier retention like the history
     * counter above. The store is the failing party here,
     * so no durable marker can floor this count across a
     * restart — the in-memory bound is the achievable one,
     * and it still retires the stanza inside one process
     * lifetime instead of cycling forever.
     */
    private readonly commitFailuresEvicted;
    private readonly commitFailures;
    /**
     * Dedup keys whose announce already left (HB-698
     * addendum 33): the post-commit sites mark a key here
     * as its upsert (or bot announce) goes out, so an owed
     * entry is only ever recorded for a message the host
     * was never told about. Same bound as the dedup map.
     */
    private readonly announcedKeys;
    /**
     * Announces still owed after a dispose-before-restart
     * commit (HB-698 addendum 33), one entry per dedup key
     * form, discharged by the redelivery dedup catches.
     * Bounded like the dedup map: an evicted entry degrades
     * to the old receipt-only redelivery for that message.
     */
    private readonly announceOwed;
    /**
     * Consecutive decrypt-failure counts per (chat, canonical peer)
     * pair (O-1470-A; keying per channel since HB-630 — a sender's
     * 1:1 ratchet session and its group sender-key chain are
     * independent sessions, so failures on one must neither arm nor
     * consume the other's recovery); reset by the next successful
     * decrypt on the same (chat, peer) pair.
     */
    private readonly decryptFailuresEvicted;
    private readonly decryptFailures;
    /**
     * HB-609 addendum 158 (fix1939): the last message id
     * already counted into each channel's decrypt-failure
     * run — a redelivery of that same id is not new
     * divergence evidence and must not advance the run.
     * Bounded like the run itself; an evicted entry
     * degrades to counting that redelivery again.
     */
    private readonly decryptStrikeLastId;
    /**
     * The same last-counted-id dedup for the MAC (HB-609
     * addendum 159, fix1959), group load-phase (addendum 161,
     * fix1961), and group signature (addendum 160, fix1960)
     * runs: a redelivery of the id already counted into a run
     * is not new persistence evidence for that channel.
     * Bounded like the runs; an evicted entry degrades to
     * counting that redelivery again.
     */
    private readonly macStrikeLastId;
    private readonly groupLoadStrikeLastId;
    private readonly groupSignatureStrikeLastId;
    /**
     * HB-723 addendum 12 (fix1937): view-once-unavailable
     * notices already surfaced, per (chat, id, participant)
     * — a redelivered notice neither re-emits nor draws
     * another retry receipt. Bounded like the dedup map;
     * an evicted entry degrades to surfacing that notice
     * once more.
     */
    private readonly viewOnceNoticeSeen;
    /**
     * Consecutive MAC-failure counts per (chat, canonical
     * peer) channel (HB-609 addendum 79): the persistence
     * accounting for the validation-class MAC failures the
     * strike counter above never sees. Keyed and tiered
     * exactly like the strike counts, and reset by the same
     * successful decrypt.
     */
    private readonly macFailuresEvicted;
    private readonly macFailures;
    /**
     * Consecutive group load-phase failure counts per (chat,
     * canonical peer) channel (HB-609 addendum 83): the
     * persistence accounting for the sender-key load failures
     * (absent or corrupt state) the plain validation surface
     * never escalated. Keyed and tiered exactly like the MAC
     * counts above, and reset by the same successful decrypt.
     */
    private readonly groupLoadFailuresEvicted;
    private readonly groupLoadFailures;
    /**
     * Per-message group load-phase decline counts (HB-609
     * addendum 121): the ack verdict spends THIS message's
     * decline budget, keyed channel + message id, while
     * the channel run above keeps the escalation verdict.
     * Keyed and tiered like the runs above; a successful
     * decrypt of the message clears its own count.
     */
    private readonly groupDeclineCountsEvicted;
    private readonly groupDeclineCounts;
    /**
     * Consecutive group signature-failure counts per (chat,
     * canonical peer) channel (HB-609 addendum 117): the
     * persistence accounting for the validation-class group
     * signature failures the plain validation surface never
     * escalated — a diverged stored signing key fails every
     * genuine message identically. Keyed and tiered exactly
     * like the group load-phase counts above, and reset by
     * the same successful decrypt.
     */
    private readonly groupSignatureFailuresEvicted;
    private readonly groupSignatureFailures;
    /**
     * Ids of messages that DECRYPTED but failed to parse (HB-609
     * addendum 4), keyed chat + canonical sender + id. A parse
     * failure is never committed and draws no receipt, so the
     * server redelivers the stanza; by then the ratchet key is
     * consumed and the redelivery fails DECRYPTION — without this
     * record that failure counted towards escalation and the third
     * redelivery reset a healthy 1:1 session over content this
     * layer simply cannot read. Bounded with oldest-first eviction
     * (invariant A): an evicted id's redelivery counts again, which
     * is safe — eviction needs a thousand newer parse failures.
     * The eviction itself lands in the second retention tier
     * (HB-609 addendum 9), so the thousand-entry flood that used to
     * reopen this hole now has to fill both tiers first.
     */
    private readonly parseFailedIdsEvicted;
    private readonly parseFailedIds;
    /**
     * Ids of messages that DECRYPTED and parsed but whose store
     * commit threw (HB-700), keyed chat + canonical sender + id.
     * The chain is the parse failure's (HB-609 addendum 4): the
     * message is never committed and draws no receipt, so the
     * server redelivers it; by then the ratchet key is consumed
     * and the redelivery fails DECRYPTION — without this record
     * that failure counted towards escalation and the third
     * redelivery reset a healthy 1:1 session over a store
     * problem, after which even healthy text failed. Bounded
     * with oldest-first eviction (invariant A), like its
     * parse-failure sibling. The eviction itself lands in the
     * second retention tier (HB-609 addendum 10): this map was
     * the one sibling addendum 9 left single-tier, so a flood of
     * a thousand newer commit failures evicted the record and a
     * redelivery of the evicted id counted towards escalation
     * again — the HB-700 hole reopening under cap pressure.
     */
    private readonly commitFailedIdsEvicted;
    private readonly commitFailedIds;
    /**
     * Ids of messages whose decrypt TIMED OUT (HB-609 addendum 5
     * facet 2), keyed like the parse/commit siblings. A timeout
     * does not cancel the operation: the background decrypt keeps
     * running and, when it wins, consumes the ratchet key and
     * stores the session — so the server's byte-identical
     * redelivery of the never-committed message then fails
     * DECRYPTION over material the background run already spent.
     * Recording the id when the timeout surfaces lets the decrypt
     * site recognise that redelivery as this same uncommitted
     * message (the parse-failure pattern, addendum 4) instead of
     * counting it as a fresh strike: one slow-store hiccup used
     * to arm the escalation counter twice. Bounded with the same
     * two-tier retention as its siblings (addenda 9/10).
     */
    private readonly timedOutIdsEvicted;
    private readonly timedOutIds;
    /** Cached 'readreceipts' privacy value; undefined until the host or a settings event supplies one. */
    private readReceiptsPrivacy;
    /** Host-supplied bot message secret resolver (D-1457-A); see MessagesServiceOptions. */
    private readonly botMessageSecret;
    /** Opt-in view-once resend (D-1505-A); see MessagesServiceOptions. */
    private readonly viewOnceResend;
    /** Optional history-sync processor (Batch J); see MessagesServiceOptions. */
    private readonly historySyncProcessor;
    private readonly historyHandleNotification;
    private notificationUnsubscribe;
    private unsubscribe;
    private receiptUnsubscribe;
    private ackUnsubscribe;
    private settingsUnsubscribe;
    /** HB-1035 addendum 26: the app-state key-request subscription's unsubscribe. */
    private appStateKeyRequestUnsubscribe;
    /**
     * HB-676 addendum 225 (fix2024): unsubscribe handles whose
     * ack refused the release (false/null or any primitive or
     * array answer, sync or async). The handle is retained and
     * retried before a restart registers again, instead of
     * being dropped at dispose while its handler stays live
     * and a second handler stacks over it. Bounded by one
     * start's subscriptions: start() refuses while any entry
     * stands, so no new subscription can join the set.
     * Pending entries are the async acks still in flight.
     */
    private readonly refusedUnsubscribes;
    private readonly pendingUnsubscribes;
    private disposed;
    private started;
    /**
     * Generation counter (HB-698 addendum 4): bumped by every
     * dispose(). Lock and receive-queue entries are stamped with
     * the generation that created them; an entry from an older
     * generation was detached by dispose() and must never be used
     * after a restart — a waiter that wakes on one re-queues on a
     * current entry instead of holding a detached lock beside a
     * new one. start() never resets this: the entries predate the
     * dispose that detached them, whatever the disposed latch says.
     */
    private generation;
    /**
     * Every long-lived timer this service arms (HB-698): the lock
     * abandon watchdog, the receive-queue watchdogs and both
     * acquireLock timers (wait and hold, addendum 2) register here
     * and dispose() clears them all, so a disposed service holds no
     * timer and can never emit on the shared bus after disposal
     * (resource-budget Bagian 2/4: dispose returns zero timers).
     */
    private readonly serviceTimers;
    /**
     * Reject functions of lock waits currently parked in acquireLock
     * (HB-698 addendum 6): dispose() settles every one with
     * 'messages/disposed' instead of merely clearing their wait
     * timers (addendum 2) — a cleared timer never fires, so
     * without this a waiter hung until its holder settled,
     * unbounded past the lock bound, with no watchdog. Entries
     * are removed when the wait settles either way.
     */
    private readonly lockWaitRejects;
    /**
     * Resolvers of receive-queue waits currently parked
     * behind a predecessor (HB-1035 addendum 56):
     * dispose() clears the watchdog timers, so without
     * this a queued stanza waited out its predecessor's
     * whole pipeline pass — unbounded by the watchdog —
     * before its requeue pass even started. Settling
     * the wait at dispose wakes the stanza into its
     * generation judgement (requeue, or decline when
     * disposed) at once. Entries are removed when the
     * wait settles either way.
     */
    private readonly receiveWaitSettlers;
    /** Settlers for in-flight bounded races (HB-1043 addenda 8/14): dispose() clears their timers, so each race registers a settler that answers its own timeout verdict instead of hanging past disposal. */
    private readonly timeoutWaitSettlers;
    /**
     * One mention reconciler per service (FIX303-EXT item 23),
     * built from the port's identity map. No group-participant
     * refresh callback: this service holds no cached group
     * metadata, and the only group source in the tree (the groups
     * service) is not reachable from here cheaply — an incomplete
     * mapping therefore keeps the caller's form instead of
     * re-reading the group. The reconciler lives for the service
     * instance's lifetime, not per run: disposing it on service
     * dispose would refuse every later reconcile after a restart,
     * and its throttle table is bounded.
     */
    private readonly mentionReconciler;
    /**
     * The injected clock's value, sanitised at the point of use
     * (HB-676 addendum 3): a host clock returning NaN or Infinity
     * passes the constructor's typeof check, and the raw value used
     * to reach the wire (`t='NaN'` on read receipts, a NaN
     * privacy_mode_ts) and the store (timestamp: NaN). A
     * non-finite reading falls back to the wall clock, the pattern
     * content.ts already uses for its injected clock. A clock that
     * THROWS when called degrades the same way (HB-676 addendum
     * 9): safeNow sits under timer watchdog callbacks and the
     * receive queue, where a raw throw would escape uncaught or
     * wedge the queue behind a sync exception.
     */
    private safeNow;
    /**
     * The stanza's own `t` as a commit timestamp (HB-1019
     * addendum 4), sanitised exactly like the newsletter
     * path: a finite in-range epoch-seconds value scales to
     * milliseconds; anything else degrades to receive time.
     * The signal-path commit used receive time always, so an
     * offline backlog message was stamped with its delivery
     * moment and sorted after history it preceded.
     */
    private stanzaTimestampMs;
    /** Arm a service-owned timer; it unregisters itself when it fires and is cleared by dispose(). */
    private setServiceTimer;
    /** Disarm a service-owned timer (a no-op once it fired or dispose() cleared it). */
    private clearServiceTimer;
    constructor(port: SessionPort, bus: TypedBus<MessagesEventMap>, options?: MessagesServiceOptions);
    get messageStore(): MessageStore;
    /**
     * Read the port's credentials without letting a throwing host
     * accessor escape (HB-790 addendum 1). The constructor check
     * (HB-790) proves creds() EXISTS; it cannot prove the call
     * itself succeeds — a host creds() can throw when called (a
     * credential-store read failure inside the host), and every
     * bare deref in this service sat outside a try, so the throw
     * escaped into whichever catch-all was nearest: on the receive
     * path that meant every inbound stanza died with no event at
     * all. A throw therefore degrades to the "no credentials
     * known" result every call site already handles for an
     * undefined return — the same degradation the bot-msmsg path
     * always applied around its own creds() read.
     */
    private portCreds;
    /**
     * Our own JID as the host credentials claim it, or undefined
     * when the claim is unusable (HB-790 addendum 5): the
     * constructor proves creds() exists and portCreds() absorbs a
     * throw, but neither proves me.id is a string — a malformed
     * return (42, ' ', '') used to pass the group-distribution
     * no-credentials gate (which only refused undefined), defeat
     * the self-filter, and land verbatim in a committed record's
     * `from`. Only a non-empty, whitespace-free string is a JID
     * claim this service may act on; anything else is the same
     * "no credentials known" result an unreadable creds() gives.
     */
    private pinnedAttr;
    private pinnedCleanAttr;
    private selfJidOf;
    /**
     * One address form as the host identity map claims it, or
     * undefined when the claim is unusable (HB-1027): the
     * constructor proves pnFor/lidFor exist, but their RETURNS
     * were trusted verbatim — 42 threw a raw TypeError out of the
     * receive/retry handlers (stanza and receipt lost silently),
     * and ' '/'' decrypted and committed under a ghost peer,
     * collapsing fromSelf onto real peers. Only a non-empty,
     * whitespace-free string widens or canonicalises anything;
     * callers fall back to the JID they already hold.
     */
    /**
     * HB-1027 addendum 11: one identity-map call, isolated — a
     * throwing pnFor used to abort the shared try around both
     * lookups, so lidFor never ran and one peer took two locks
     * (the widening-lock race) or lost its alternate form. A
     * failing call reads as no known form; the sibling call
     * still runs.
     */
    private identityLookupOf;
    private identityFormOf;
    deadLetters(): DeadLetterEntry[];
    private copyDeadLetterEntry;
    /**
     * Invoke the content hook with full isolation (HB-676
     * addendum 23): a synchronous throw and an asynchronous
     * rejection are both swallowed — the hook's declared type is
     * void, but an async host hook still returns a promise, and
     * ignoring it orphaned the rejection.
     */
    private invokeOnContent;
    /**
     * Call one host unsubscribe defensively (HB-899 addendum 3): a
     * non-function or throwing unsubscribe must not stop teardown
     * halfway. HB-676 addendum 225 (fix2024): an ack refusing the
     * release — false/null or any primitive or array answer, sync
     * or async — retains the handle for a retry before restart,
     * exactly like the other services' unsubscribe judgement; a
     * void or object ack releases. A throw or rejection keeps the
     * addendum 3 verdict (the release landed or cannot be proven
     * refused, and restart is never wedged by it). fix2132
     * (HB-676 addendum 253): a definitive record ack
     * (acknowledged:false or a non-empty error) refuses the
     * release on both arms through isVoidOrObjectAck, whose
     * root judgement carries those fields since
     * fix2089/fix2090/fix2095.
     */
    private callUnsubscribe;
    start(): void;
    dispose(): void;
    /**
     * HB-1035 addendum 26: ask the primary for the app-state
     * keys the core's syncd fetch named. The request is a
     * protocol message to the account's own primary JID
     * (the companion's me id without its device part); the
     * primary answers with a key share, which the receive
     * path hands to the core. Fire-and-forget sync duty: a
     * send failure is contained by the caller.
     */
    private sendAppStateKeyRequest;
    send(chatJid: string, content: ContentInput, opts?: SendOptions): Promise<StoredMessage>;
    /**
     * The one send path for every stanza this service emits with content
     * (messages and sender-key distributions): the tracked send when the
     * port offers it, the synchronous handoff otherwise. A distribution
     * sent through the untracked path used to report success while its
     * frame never left (HB-526 addendum): the caller then recorded the
     * member as delivered and never re-supplied the chain. Routing both
     * paths through here keeps a tracked rejection visible to the
     * caller's retry budget instead of silently recorded as delivered.
     * Receipt stanzas stay on the plain sendNode — they are
     * fire-and-forget by design and never feed a delivery record.
     */
    /**
     * HB-1044 addendum 8: one send-path signal call, wrapped
     * like the send port (addendum 7). The signal provider
     * is a host seam: a plain Error from a host store hiccup
     * used to escape send() uncoded, read as non-transient,
     * and dead-letter on the first attempt — while the same
     * failure as a structured SignalError retries and
     * recovers. A foreign throw becomes the canonical
     * transient SignalError for the operation (the in-tree
     * engine's own codes, message preserved so the
     * no-session classification keeps its evidence);
     * structured errors keep their own code.
     */
    /**
     * One send-path bundle injection with its ack judged
     * (HB-614 addendum 27, fix1900): a false/null answer is
     * the provider's definitive refusal — the bundle used to
     * count as landed, encrypt still found no session, and
     * the send dead-lettered as permanent no-session after
     * one attempt. It takes the throw path
     * (signal/session-init-failed, transient, so the retry
     * budget runs), exactly as the retry-receipt injection
     * already judges the same ack (fix1838); a void ack stays
     * a landed bundle. HB-614 addendum 28 (fix1984): a
     * primitive, array, or object ack is the same refusal —
     * the contract is Promise<void>, so only void landed.
     */
    private processPeerBundleAcked;
    private signalCall;
    /**
     * HB-1069: attach the peer's stored trusted-contact token
     * to one outgoing 1:1 stanza and trigger issuance when
     * one is due. The recorded donor pattern: issuance is
     * fire-and-forget beside the send — it is triggered here,
     * observed on 'messages.tc-token-issuance-failed' when it
     * fails, and never charged to the send verdict; the
     * attach reads the token already stored (a token issued
     * by this trigger attaches from the next send on). The
     * attach read itself is bounded like every other service
     * await, and every failure of either facet degrades to
     * "no token node" — a tokenless 1:1 stanza is the
     * pre-HB-1069 shape, never a failed send. The node the
     * port answers is validated at this boundary (the
     * recorded <tctoken t="..."> shape, token bytes within
     * the stored-token cap) and copied, so a malformed or
     * later-mutated host node cannot ride the stanza.
     */
    private attachTcToken;
    private sendStanza;
    private sendStanzaPort;
    /**
     * Fire-and-forget receipt handoff (HB-676 addendum 29): a
     * synchronous throw and an async rejection both surface on
     * 'messages.receipt-failed'; onConfirmed runs only once the
     * handoff is known good (immediately for a synchronous port,
     * on resolution for a thenable one), so dedup marking never
     * claims a receipt the port failed to take.
     */
    private sendReceiptNode;
    /**
     * The retry backoff wait, guarded (HB-676 addendum 5): an
     * injected sleep that throws when called used to escape the
     * backoff sites raw — the constructor's typeof check cannot
     * see a call-time throw — bypassing the dead-letter record in
     * sendWithRetry and reaching the caller as an un-coded error.
     * A throwing sleep degrades to the structured backoff failure
     * here; callers route it through their normal failure path.
     * HB-676 addendum 224 (fix2023): a non-void sleep ack is the
     * same failure — the contract is Promise<void>, so a sleep
     * answering false/null or any primitive, array, or object
     * without waiting must not read as slept and release the
     * retry without its backoff.
     */
    private sleepOrStructured;
    /**
     * The candidate chat set for the duplicate-id guard: the forms
     * a send is addressed under PLUS each form's linked alternate
     * (HB-737 addendum 3). A record committed under the PN form
     * before the LID<->PN link was learned is invisible to a
     * LID-addressed send that only consults the forms it uses —
     * both frames then leave under one id and the store ends up
     * holding two records for it. The retry-receipt lookup already
     * widens its keys this way (alternateFormsOf); the guard now
     * consults the same space.
     */
    private duplicateGuardCandidates;
    /**
     * The HB-737 duplicate-id guard, shared by send() (before the
     * lock) and sendOnce (inside the lock, HB-737 addendum 2): a
     * caller-supplied id already committed as an OUTBOUND message
     * with DIFFERENT content is refused as
     * 'messages/duplicate-message-id'; the same id with IDENTICAL
     * content is the HB-533 legitimate re-send and passes. An id
     * already committed as an INBOUND message is refused too
     * (HB-737 addendum 4), under its own code. The inbound record
     * is read explicitly (HB-910 addendum 1): the store's get()
     * prefers the outbound record, so when both records coexist
     * under one id the peer's record would otherwise be shadowed
     * there and a re-send with content identical to our outbound
     * record would sail through — its frame leaving under an id
     * the peer already used for their own message. A store read
     * that fails degrades to "no record" — the guard must never
     * fabricate a refusal from a broken store.
     *
     * A retry-receipt re-send (isRetryResend) is exempt from the
     * inbound-collision branch only: it replays OUR OWN stored
     * outbound message at the peer's explicit request, it does not
     * mint a new send under the id, and the receipt by construction
     * names our message (HB-694). The outbound different-content
     * branch still applies to it.
     */
    private assertNoConflictingCommittedId;
    private sendWithRetry;
    private sendOnce;
    /**
     * Deliver the current sender-key distribution to every member that
     * does not already hold it, one authenticated 1:1 stanza per member.
     * The distribution bytes are secret key material: they are encrypted
     * under each member's 1:1 session and never sent to the group
     * itself, so no router — including the server — ever sees the chain
     * key. Each member has its own bounded retry budget, separate from
     * the message-send budget. A member whose distribution ultimately
     * fails is isolated (HB-518 addendum 1): the failure is announced
     * on 'messages.distribution-failed', the members that did receive
     * the distribution are recorded immediately, and the group
     * ciphertext still goes out to them — the skipped member recovers
     * through the retry-receipt path on a later send. Only when NO
     * member holds the sender key does the failure fail the send: a
     * ciphertext with no possible recipient must not be sent.
     */
    /**
     * Whether an address names OURSELVES under any form the
     * identity map links (HB-684 addendum 3 / HB-790 addendum 4):
     * the comparison is over peer-id SETS — the canonical form,
     * the raw form, and every linked alternate of both sides —
     * never a single spelling, because our own address arrives
     * under whichever form the caller (or the server) holds.
     */
    /**
     * Reset a peer whose stored session is corrupt (HB-636
     * addendum 14). A failing reset (a store without the removal
     * surface, say) must not mask the fail-fast refusal the caller
     * is about to raise, so its error is swallowed here — the
     * corrupt record stays wedged, but the send still fails fast
     * and the next inbound-driven recovery can retry the reset.
     */
    /**
     * Record one account's device roster (HB-1057): the
     * notifications surface reports device lists through its
     * onDevicesUpdate callback, and the host feeds them here
     * (or answers the deviceRoster option) so sends can fan
     * out per device. Entries are shape-guarded and bounded
     * like every other collection; a malformed roster is
     * ignored whole, never partially trusted.
     */
    noteDevices(userJid: string, devices: string[]): void;
    /**
     * HB-1057 addendum 9 (fix1474): one account's noted
     * roster across its linked names — the canonical
     * name first, then every linked form's name. A hit
     * under a non-canonical name migrates to the
     * canonical slot (and retires the other forms), so
     * the roster a pre-link noteDevices recorded stays
     * readable after the link is learned, for the peer
     * fan-out and the own-device copies alike.
     */
    private deviceRosterOf;
    /**
     * Fetch one peer device's pre-key bundle from the server
     * (HB-1056): an iq in the recorded encrypt namespace
     * naming the device JID, answered by the bundle shape the
     * retry-receipt parser already reads (registration +
     * type/identity/skey/key material). The bundle is parsed
     * and shape-guarded, never processed — pair it with the
     * send's peerBundle option, or let the send path fetch
     * and establish on its own when no session exists.
     * Failures are the structured 'messages/bundle-fetch-failed'.
     */
    fetchPeerBundle(jid: string): Promise<PeerPreKeyBundle>;
    /** Whether two addresses name the same account under any linked form (HB-1057 device binding). */
    private sameAccount;
    /**
     * Validate a device list against its account (HB-1057):
     * every entry a digit user address of THAT account,
     * deduplicated by session slot, capped. Answers undefined
     * for a malformed list; the send path turns an explicit
     * list's malformation into the structured refusal, while
     * roster answers degrade to no roster.
     */
    private validatedDeviceEntries;
    /**
     * One host roster answer under the service time bound
     * (HB-1057 addendum 6): the roster option is a host seam
     * like the store and the tc-token read, and every other
     * host await on the send path races the bound — the
     * roster awaited raw, so a roster that never settles
     * hung the send before its first encrypt: the caller
     * got the lock-timeout race verdict while the operation
     * itself never settled, with no verdict, dead letter or
     * frame. The option's documented degradation (a failed
     * or malformed answer falls back to the single-device
     * send) now covers the hanging answer too: expiry
     * answers undefined, exactly like a roster throw, and
     * the callers' validation judges what remains.
     */
    private rosterAnswer;
    /**
     * The validated participants of one group (HB-1082),
     * from the host's groupParticipants option: bounded
     * like the device roster, and only digit user
     * addresses (never ourselves) survive validation.
     *
     * HB-1082 addendum 1: a failing, hanging or malformed
     * answer no longer expands to nobody in silence — the
     * swallowed empty list failed a status post as a
     * misleading broadcast-unsupported dead letter and
     * reported its group notice as group-members-required.
     * The lookup failure now surfaces with its own code
     * (the timeout keeps its dedicated code); an absent
     * option or an explicit undefined answer still expands
     * to nobody, which is the host stating it has no list.
     */
    private groupParticipantsOf;
    /**
     * The per-target status-mention notices (HB-1082):
     * every mentioned user receives the notice 1:1 and
     * every mentioned group receives it as a group send
     * to its participants, each naming the landed
     * status post's key. The notice content stamps its
     * own messageSecret and the build attaches the
     * is_status_mention / is_group_status_mention meta.
     * Failures are isolated per target and announced on
     * the fan-out event; the post itself already
     * committed and never re-opens for a notice.
     */
    private sendStatusMentionNotices;
    /**
     * The device JIDs one account's sends fan out to
     * (HB-1057): the send's explicit list when supplied
     * (refused structurally when it names another account),
     * else the noted roster, else the host roster option,
     * else the addressed JID alone — the pre-fan-out shape.
     * The addressed device always leads, so the primary copy
     * is the one the caller addressed.
     */
    private resolvePeerDevices;
    /** Our own other devices for deviceSentMessage copies (HB-1057); the sending device itself is always excluded. */
    private resolveOwnDevices;
    /**
     * Parse a fetched-bundle iq reply (HB-1056): the reply
     * carries the bundle under a `<list><user>` (or bare
     * `<user>`) entry for the device, in the same key-material
     * shape the retry-receipt bundle parser reads — a
     * `<registration>` sibling plus type/identity/skey/key
     * material, either under a `<keys>` child or as direct
     * siblings (the upload shape). Every field is
     * shape-guarded by the shared parser; anything malformed
     * answers undefined, never a throw on wire data.
     */
    private parseFetchedBundle;
    /** One bundle candidate node (HB-1056): registration plus key material, parsed by the retry-receipt bundle machinery. */
    private parseBundleCandidate;
    /**
     * Fetch one device's bundle over the port query
     * (HB-1056). Answers undefined on every failure —
     * no query surface, a refused iq, an unparseable reply —
     * recording the failure against the peer slot so the
     * send retry loop does not hammer the iq inside the TTL,
     * and announcing it on 'messages.bundle-fetch-failed'.
     */
    private fetchBundleForDevice;
    /**
     * The detailed fetch (HB-1056 addendum 3): the failure
     * code travels with the miss, so the establishment
     * caller can tell a transient transport failure (the
     * iq never landed — a retry after reconnect heals it)
     * from a permanent one (the server answered and no
     * usable bundle exists). The TTL still suppresses the
     * iq itself, but a TTL hit now answers with the code
     * the suppressed fetch recorded instead of a bare
     * miss the caller flattened into the permanent
     * no-session verdict.
     */
    private fetchBundleForDeviceDetailed;
    /**
     * Every session slot a bundle-fetch TTL entry for
     * this device may sit under (HB-1056 addendum 7,
     * fix1453): the canonical slot, the spelling's own
     * slot, and each linked alternate's slot at the
     * device's index — the failureKeysFor space
     * applied to the TTL maps.
     */
    private bundleFetchSlotsFor;
    /** Drop the bundle-fetch TTL entry (stamp, code, stanza code) under every given slot (HB-1056 addendum 7). */
    private clearBundleFetchFailure;
    /**
     * Establish a session from a fetched bundle (HB-1056):
     * fetch, process, report. 'unavailable' when the port
     * offers no query (establishment stays caller/receipt
     * driven, as before); 'failed' when a fetch ran and did
     * not establish. Disposal mid-flight refuses as disposed,
     * exactly like the supplied-bundle path.
     */
    private establishFromFetchedBundle;
    /**
     * Encrypt for one peer device, establishing the session
     * when none exists (HB-1056): the canonical slot, the
     * alternate/legacy slots, a caller-supplied bundle, then
     * a fetched bundle — in that order — before the permanent
     * 'messages/no-session' verdict. A corrupt stored session
     * resets and re-establishes from a fetched bundle when
     * one can be had. Every other failure keeps the HB-704
     * classification: only a genuine no-session becomes the
     * permanent verdict.
     */
    private encryptForPeerDevice;
    private resetPeerTracked;
    private awaitPeerSessionResetsSettled;
    private resetCorruptPeer;
    private isSelfAddress;
    private ensureGroupDistribution;
    private ensureGroupDistributionLocked;
    /**
     * Encrypt one distribution for one member and send it, with its own
     * bounded retry budget. The send is tracked when the port offers
     * it (HB-526 addendum): a rejected tracked send is a transient
     * failure inside this budget, and the member is only marked
     * delivered by the caller once this resolves — a frame that never
     * left must never become a delivery record.
     */
    private sendDistributionToMember;
    /**
     * The receive-queue key for a stanza: the SENDER's peer id, never
     * the chat. A sender-key distribution arrives in the sender's 1:1
     * chat while the group ciphertext it unlocks arrives in the group
     * chat — only the shared sender key serialises the two (HB-540).
     * Stanzas whose sender cannot be determined share the empty key;
     * handleIncoming rejects them with a structured event either way.
     */
    private receiveKeyOf;
    /**
     * Serialise handleIncoming per sender (HB-540, invariant C: receive
     * order decrypt → commit → receipt). The stanza dispatcher hands
     * stanzas over synchronously without awaiting, so without this
     * queue a group ciphertext could start decrypting before the
     * distribution stanza right ahead of it had committed its sender
     * key — the message then failed with 'signal/no-sender-key' and,
     * v3 sending no retry receipt on decrypt failure, was lost.
     *
     * The wait for a turn is bounded by the same watchdog as the send
     * locks: on timeout the watchdog event fires and the stanza
     * proceeds anyway — the wait is cancelled, the holder is never
     * killed mid-operation, and no message is dropped over a stuck
     * queue. Queue entries delete themselves as soon as they drain.
     * A stanza that wakes on a queue entry detached by dispose()
     * (HB-698 addendum 4) is queued again on the current
     * generation's entry instead of running beside stanzas queued
     * on a new one, so the per-sender order survives a restart.
     */
    private enqueueReceive;
    private handleIncoming;
    /**
     * View-once-unavailable notices (D-1505-A): a `<notification>` of
     * the recorded fanout type reports that a view-once message is no
     * longer available on the phone. The notice is surfaced as
     * 'messages.view-once-unavailable' with whatever key material the
     * stanza actually carries — every attribute is shape-guarded and
     * nothing is fabricated for a stanza that lacks it. Only when the
     * host opted in (`viewOnceResend`) does the service also ask the
     * phone to send the message again, using the tree's recorded
     * retry-receipt shape; a failed ask is reported on
     * 'messages.receipt-failed', never thrown into the stanza route.
     */
    private handleViewOnceUnavailableNotice;
    /**
     * The decrypt-failure counter key for one channel: chat +
     * canonical sender (HB-630). For a 1:1 chat the chat component
     * is canonicalised to the sender too (HB-630 addendum 1,
     * mirroring uncommittedRecordKeyOf): the raw chat form split a
     * linked peer's counter in two — a success under one address
     * form did not break the other form's run, so non-consecutive
     * failures escalated into a reset of a healthy session, while
     * alternating-form failures never reached the threshold at
     * all. A broadcast chat takes the same canonical-poster key
     * (HB-609 addendum 60): a broadcast stanza decrypts under
     * the poster's peer ratchet, so its failures and successes
     * belong to the poster's 1:1 run — keying them under
     * `status@broadcast` split one session's run across two
     * counters, so alternating failures never reached the
     * threshold and a 1:1 success never broke a broadcast run.
     * Only a group chat keeps the chat verbatim: there the
     * sender-key chain really is a separate session. HB-1045:
     * the sender component is the canonical session peer id, so
     * the run is per device — one device's failure run neither
     * escalates into a reset of the other device's healthy
     * session nor is broken by the other device's successes.
     */
    private failureKeyOf;
    /**
     * Every failure-counter key of one channel under the address
     * forms linked RIGHT NOW (HB-630 addendum 2): the canonical
     * session peer id, each linked form's slot at the same device,
     * and the legacy bare names. The counter used to live under
     * the single form canonical at stanza arrival, so a run split
     * across a LID<->PN link learned mid-run — two failures under
     * the LID form, the third under the PN form — never reached
     * the threshold on time, and a success under one form did not
     * break the other form's run. Reads take the maximum across
     * these keys; writes canonicalise onto the current key and
     * delete the rest, mirroring uncommittedMessageKeysFor.
     */
    private failureKeysFor;
    /**
     * Every session slot a retry-stamp series for this sender
     * may sit under (HB-609 addendum 72): the slot that just
     * decrypted, the canonical slot the stamp was written
     * under, each linked form's slot at either device, and
     * the legacy bare names — the failureKeysFor peer-id
     * space, applied to the stamp map.
     */
    private retryStampPeerIdsFor;
    /**
     * Every bookkeeping name one peer account may sit
     * under right now (HB-609 addendum 141 family): the
     * canonical name, the spelling's own qualified name,
     * and each linked alternate's qualified name. Caps
     * and budgets keyed by peer name read the maximum
     * across these names and write the canonical one,
     * mirroring failureKeysFor/setDecryptFailureRun — a
     * LID<->PN link learned mid-series otherwise flips
     * the canonical name and opens a second budget
     * beside the spent one. An unlinked LID peer's set
     * holds only its `lid-` name, so a same-digits PN
     * peer's budget is never read into it (HB-684
     * addendum 8); the bare-digit legacy name rides the
     * PN form's canonical name once the link is known.
     */
    private linkedPeerNamesOf;
    /**
     * Every session slot a retry-stamp series for this
     * sender may sit under, derived from the canonical
     * sender JID and the slot that just failed
     * (HB-609 addendum 141, fix1449): the slot itself,
     * each linked name's slot at the slot's device,
     * and the legacy names — the retryStampPeerIdsFor
     * space for callers that hold no raw sender
     * spelling. The device comes from the slot alone:
     * the canonical JID is bare, and widening to its
     * device 0 would import the primary device's
     * series into a companion's.
     */
    private retryStampPeerIdsLinked;
    /** The stamp keys of one (sender, message) series across every linked slot, with the current slot's key canonical (HB-609 addendum 141). */
    private retryStampKeysLinked;
    /**
     * One stamp series read across its linked keys
     * (HB-609 addendum 141): the committed stamp is
     * the maximum any form reached, and reservations
     * held under any form count — a build that
     * reserved under the pre-link key and a build
     * after the flip must not stamp the same count.
     */
    private retryStampAcross;
    /**
     * The recovery series cap across linked stamp
     * keys (HB-609 addendum 141): at the cap the
     * message dead-letters once — the exhausted mark
     * is read across every form and written on the
     * canonical key, so a link learned mid-series
     * cannot dead-letter the same message twice.
     * Returns true when the series is exhausted.
     */
    private recoverySeriesExhausted;
    /** The channel's consecutive-failure count across every linked form (HB-630 addendum 2). */
    private decryptFailureRunOf;
    /** Write the run onto the canonical key and canonicalise away the other forms' entries (HB-630 addendum 2). */
    private setDecryptFailureRun;
    /** The channel's consecutive MAC-failure count across every linked form (HB-609 addendum 79). */
    private macFailureRunOf;
    /** Write the MAC run onto the canonical key, canonicalising the other forms away like the strike run. */
    private setMacFailureRun;
    /** The channel's consecutive group load-phase failure count across every linked form (HB-609 addendum 83). */
    private groupLoadFailureRunOf;
    /** Write the group load-phase run onto the canonical key, canonicalising the other forms away like the MAC run. */
    private setGroupLoadFailureRun;
    /** The channel's consecutive group signature-failure count across every linked form (HB-609 addendum 117). */
    private groupSignatureFailureRunOf;
    /** Write the group signature run onto the canonical key, canonicalising the other forms away like the load-phase run. */
    private setGroupSignatureFailureRun;
    /**
     * Every address form of one JID known RIGHT NOW (HB-556
     * addenda 1 + 4 + 5): the JID itself, the identity map's
     * linked forms of it, and the device-stripped form of each.
     * This is the set the post-wait gate and the pre-frame
     * revalidation compare against the forms a send actually
     * locked — the identity map mutates at runtime, so the set is
     * recomputed at each check, never cached. A malformed identity
     * form never widens the set.
     */
    /**
     * The hosted/plain equivalents of one address
     * (HB-737 addendum 9): a hosted account's JID and
     * its plain twin name the same account, but every
     * form set in this service treated them as
     * strangers — a record committed under the hosted
     * spelling was invisible to the plain spelling's
     * guard, lookup, and ack verdicts. The user and
     * device parts carry over verbatim; only the
     * server swaps (hosted <-> s.whatsapp.net,
     * hosted.lid <-> lid).
     */
    private hostedEquivalentForms;
    private addressFormsOf;
    /**
     * HB-914 addendum 3: every message key a key-bearing content
     * carries (reaction/delete/pin key, pollVote pollKey,
     * secretEncryptedMessage targetMessageKey, scheduledCallEdit
     * key) must name a message in the chat this send targets.
     * The key chat is bound when it falls in the target's
     * address-form set (bare/device/linked-alternate forms of
     * both the resolved target and the caller's spelling), or
     * when its own form set meets that set — a device-form key
     * chat for a bare-form target names the same chat. A
     * non-string key chat is left to the builder's own refusal,
     * exactly as before. Addendum 4: the collection walks through
     * forward wrappers — the encoder encodes a forward's inner
     * content recursively, so a key-bearing kind inside a forward
     * names its key on the wire exactly like a top-level one and
     * takes the same binding (including the pollVote and status
     * reaction bindings below). The walk mirrors the encoder's
     * 32-level nesting cap, so a cyclic forward chain stops here
     * and takes the encoder's own depth verdict. Addendum 6:
     * quoted references join the collection (their chat encodes
     * as the context remoteJid), the walk covers every nested
     * content the encoder recurses into, and a declared key
     * participant binds to the authors this chat can hold.
     */
    private assertTargetBoundKeys;
    /** The canonical (phone-number) form of a JID when the identity map already links its other form; the JID itself otherwise. */
    private canonicalJid;
    /**
     * The bare peer name of a JID's canonical form (HB-549
     * addenda 3–4): cross-form bookkeeping (retry budgets, chain
     * keys) is keyed under the canonical peer account, never
     * under a linked alternate form. Session addressing uses
     * canonicalSessionPeerId (HB-1045).
     */
    private canonicalPeerId;
    /**
     * The session peer id of a JID's canonical form (HB-1045):
     * the canonical peer NAME (HB-549 — sessions live under the
     * canonical form, never a linked alternate) carrying the
     * device of the JID as addressed. The identity map answers
     * bare forms, so canonicalising the whole JID first would
     * strip the device a companion stanza arrived with; the
     * device is read from the original JID and re-attached to
     * the canonical name.
     */
    private canonicalSessionPeerId;
    /**
     * The OTHER linked address form of a JID, when the identity map
     * knows one (HB-549 addendum 5): records written before a
     * LID<->PN link was learned sit under the form in use at the
     * time, so a lookup that only consults the canonical form
     * misses them once the link lands. Malformed forms never widen
     * the lookup.
     */
    private alternateFormsOf;
    private buildReceiptNode;
    /**
     * HB-795 addenda 87/89: a group stanza is a group-status
     * stanza when it carries the `is_group_status` meta —
     * the pre-decrypt verdict every receipt on the receive
     * path answers by (the proto wrapper/flag confirms it
     * after decrypt for wrapped posts).
     */
    private isGroupStatusStanza;
    /**
     * Awaited store access (HB-676 addendum 28): a host store may
     * answer asynchronously, and every site must see the settled
     * result — an unawaited commit rejection used to leave dedup,
     * receipt and announce running as if the message had
     * committed, and an unawaited read answered a truthy Promise
     * that read as "already committed". A settled value that is
     * not a record object is no record.
     */
    /**
     * A store record is only the record that was asked for
     * (HB-1007 addendum 4): a host store answering with another
     * row's record — different id, or a chat that is no form of
     * the requested chat — used to resend that record's content
     * to the retry requester, swallow a stanza as already
     * committed, and name another author in a read receipt.
     * A wrong-row answer is no record.
     */
    private validatedStoredRecord;
    /**
     * Settle one store lookup result under the service bound
     * (HB-1004 addendum 367, fix1571): the settled value is
     * boxed before adoption so a revoked record — unreadable
     * as a thenable, its `then` read throws inside adoption —
     * reaches validatedStoredRecord as the settled value it
     * is and answers no-record, instead of rejecting the
     * lookup as a store failure. A live value whose `then`
     * getter throws stays a store failure (HB-676 addendum
     * 51): only revocation, which Array.isArray names
     * exactly, takes the settled-value path.
     */
    private awaitStoreLookup;
    private storeGet;
    /**
     * One store lookup under the service's time bound
     * (HB-885 addendum 5 / HB-1043 addendum 7): a store get
     * that never settles used to wedge the retry-receipt
     * chain behind it forever and accumulate ack handlers
     * without bound — neither caller had any other way to
     * make progress, because the lookup IS their progress.
     * The bound is the lock bound the rest of the service
     * already runs on; expiry rejects with the structured
     * store-lookup-timeout verdict, which both callers
     * already route through their store-failure paths (the
     * retry cap stays uncharged, the ack rejection parks).
     * The underlying store promise is adopted through the
     * race, so a late settlement or rejection is consumed,
     * never orphaned.
     */
    private storeGetBounded;
    /** The inbound lookup under the same bound (HB-1043 addendum 8): the duplicate-id guard and the read-receipt batch await it on the send path. */
    private storeGetInboundBounded;
    /** Race one await against the service time bound; expiry rejects with the caller's structured verdict. */
    private withServiceTimeout;
    /**
     * One receive-path decrypt under the service time bound
     * (HB-1043 addendum 13): a decrypt that never settles
     * used to hang the stanza past the ack bound with no
     * verdict. Expiry rejects as the liveness verdict
     * (HB-609 addendum 5 facet 2) — the background
     * operation may still consume the ratchet key, so the
     * failure site records the never-committed id and
     * declines the ack for the redelivery, exactly like a
     * provider lock timeout.
     */
    private decryptBounded;
    /**
     * Race one await against an explicit bound (HB-1043
     * addenda 8/14): expiry — or disposal, which clears the
     * timer — rejects with the caller's structured verdict.
     * The abandoned work stays subscribed through the race,
     * so a late settlement is consumed, never orphaned.
     */
    private raceWithBound;
    /**
     * The retry-receipt hop bound (HB-885 addenda 5/6),
     * progress-aware: raceWithBound's fixed window cut a
     * handler whose bounded phases were still settling —
     * under scheduler delay the phases' own timers and
     * the bound timer race, and a distribution failure
     * landing one phase past the window was abandoned
     * and its failure signal suppressed as post-abandon
     * (addendum 12's guard) even though the handler had
     * advanced through every phase inside its own bound.
     * Each phase transition the handler notes re-arms
     * the window; a phase still in flight when a window
     * expires (a distribution encrypt crossing the bound
     * is addendum 12's case) abandons exactly as the
     * fixed bound did. HB-885 addendum 14: the 1:1 lookup
     * scan's per-form settles note progress like every
     * other bounded phase — the scan used to note
     * nothing, so a cumulative slow scan of in-bound
     * lookups abandoned mid-search on every redelivery
     * and the receipt was never answered; a single
     * lookup still in flight at the window abandons
     * exactly as before.
     * Disposal settles like raceWithBound's.
     */
    private raceHopBound;
    /** The inbound record, awaited, with the get() fallback for stores without getInbound (HB-910, HB-676 addendum 28). */
    private storeGetInbound;
    /** Commit one record, awaited (HB-676 addendum 28): a rejection propagates to the caller's commit-failure path. */
    private storeUpsert;
    /**
     * Retain one committed record's message secret (HB-795
     * addendum 91). Status secrets expire with their
     * surface: a status-broadcast or group-status record's
     * secret lives 24h past the message timestamp, the
     * recorded status lifetime. A disappearing message's
     * secret follows its expiration where the record states
     * one — this layer's records carry the wrapper verdict
     * only, so no expiry is invented for them here.
     */
    private retainCommittedSecret;
    /**
     * Forget one message's retained secret under every
     * address form of its chat (HB-795 addendum 91): the
     * capture keyed the commit's chat spelling, and a
     * revoke naming the linked form must still reach it.
     * Best-effort and settled, like the capture.
     */
    private forgetRetainedSecret;
    /**
     * Whether a stored record's author is this stanza's sender, in
     * any linked address form (HB-627 addendum 5): the durable
     * committed-check keyed only chat+id, so a group participant's
     * message was swallowed — and receipted — over ANOTHER
     * participant's record under the same id. A record by anyone
     * else is not evidence this stanza committed. The comparison
     * walks every form of both spellings, device suffixes
     * included, exactly like dedupKeysFor.
     */
    private storedSenderMatches;
    /**
     * The username fields one stanza carries for its message key
     * (HB-1013): a 1:1 peer stanza names the sender in the
     * `username` attribute; an own-device echo names the
     * RECIPIENT peer in `peer_recipient_username` (the `username`
     * attribute there would be our own and is never mapped); a
     * group/broadcast/channel stanza names its author in
     * `participant_username`. Values are sanitised at the
     * boundary — a non-string, blank, whitespace-bearing or
     * overlong attribute maps to nothing rather than rejecting
     * the message over a display field.
     */
    private stanzaUsernames;
    /**
     * Every dedup key form of one incoming message (Bagian 5 +
     * MS-002): the canonical sender form, the raw form the stanza
     * arrived in, and the other address form whenever the identity
     * map links one. A first delivery recorded before the PN/LID
     * link was known sits under the raw form; a later redelivery
     * under the other form canonicalises differently, so dedup must
     * consult — and commit — all of the forms, or the same message
     * is processed twice. For a 1:1 chat the chat itself is the
     * sender in both forms, so the chat component varies with the
     * sender form; for a group the chat is fixed and only the
     * participant component varies.
     */
    private dedupKeysFor;
    /**
     * Send the delivery receipt for a committed message and record
     * the success against every dedup key form (HB-561): a failure
     * leaves the keys unmarked, so a redelivery re-sends the receipt
     * from the dedup branch instead of acknowledging nothing.
     */
    private sendReceipt;
    /**
     * HB-1035 addendum 14 (facet 1): the second receipt a
     * committed history-sync message draws — type 'hist_sync'
     * addressed to the normalized (device-stripped) user JID,
     * the phone's sync-progress acknowledgement. The recorded
     * flow sends it for every committed history chunk, from
     * the core, whether or not a host history processor is
     * wired; without it the phone's initial sync stalls
     * mid-chain. Own-device history draws it too: the
     * HB-684 exemption covers the delivery receipt (our own
     * message needs no delivery ack), while hist_sync acks
     * sync progress to the account, not delivery to a peer.
     * Marking follows HB-561: only a confirmed handoff marks
     * the keys, so a failed send is retried on redelivery.
     */
    private sendHistSyncReceipt;
    /**
     * HB-1035 addendum 14 (facets 1+3): record a history-sync
     * commit — the keys feed the pre-decrypt dedup branch's
     * hist_sync retry, and the core port hears the commit so
     * its app-state resync trigger fires. The port call is
     * fire-and-forget core plumbing (the resync also triggers
     * on ib/offline and the dirty mark), so a port failure
     * never breaks the pipeline behind a landed commit.
     */
    private noteHistoryCommitted;
    /**
     * Encrypted message-edit wiring (D-1475-A): when the decoded
     * message carries a secret-encrypted edit add-on in the object
     * shape message-edit.ts records, decrypt it with the ORIGINAL
     * message's secret (from its store record) and surface the
     * decrypted replacement as a 'messages.update' — the treatment
     * the report prescribes, equivalent to a plaintext edit.
     * Failures surface on 'messages.decrypt-failure' with the
     * module's structured code and never break the pipeline.
     *
     * The wire half is recorded from the clean reference schema:
     * Message field 82 carries the SecretEncryptedMessage
     * sub-message (targetMessageKey 1, encPayload 2, encIv 3,
     * secretEncType 4, remoteKeyId 5), and the proto parser now
     * surfaces it as the `secretEncryptedMessage` content kind, so
     * a stanza whose content is only this add-on reaches this hook
     * through the ordinary decrypt → commit path. The hook is live:
     * it also still recognises the bare object shape a host-side
     * decoder may feed this service directly.
     */
    private processEncryptedEdit;
    /**
     * Decrypt one bot msmsg payload (D-1457-A) WITHOUT announcing it:
     * the announcement is a separate step (announceBotMsmsg) so the
     * caller can hold it until after dedup, commit and receipt
     * (HB-580, Bagian 3). Returns undefined when the host supplied no
     * secret for this stanza — the payload is then not this
     * service's to open and the stanza flows on untouched — and
     * 'failed' when decryption was attempted and failed, which is
     * reported on 'messages.decrypt-failure' with the structured
     * 'meta-ai/...' code: the payload was addressed to this path,
     * not to the signal pipeline. The candidate message ids are the
     * id forms the stanza itself names, plus the stanza id; the
     * candidate targets are the account's own ids (its phone-number
     * form and, when the identity map links one, its LID form).
     *
     * HB-1038 addendum 15 (fix1291): open the stanza's bot
     * msmsg candidates in preference order. A candidate
     * whose bytes do not open under the resolved secret
     * yields to the next — the first msmsg used to be the
     * only one tried, so a broken first payload shadowed
     * a genuine second one exactly as a broken first enc
     * did before addendum 125. The secret resolves once
     * for the whole walk; a transient secret verdict
     * (unavailable, stopped, none) ends it at once, since
     * no later candidate can open without the secret
     * either. The decrypt-failure event and the
     * failed-open charge belong to the final verdict
     * only: one emit, with the last candidate's code.
     */
    private decryptBotMsmsgCandidates;
    /** Resolve the bot secret once for one stanza's candidate walk (fix1291): 'none' when the host supplied no secret surface, 'unavailable' on a transient resolver verdict, 'stopped' when disposal cut the resolve short. */
    private resolveBotMsmsgSecret;
    /** Open one bot msmsg candidate under an already-resolved secret (fix1291): the candidate message ids are the id forms the stanza itself names, plus the stanza id; the candidate targets are the account's own ids. Throws the structured meta-ai verdict on a failed open. */
    private openBotMsmsg;
    /**
     * Interop recognition: a committed inbound message whose sender
     * or chat is an interop JID is re-emitted on the service bus as
     * an 'interop' event, so hosts can route that traffic without
     * sniffing JIDs themselves. Recognition is best-effort — it runs
     * after the commit and must never break message handling.
     */
    private announceInteropMessages;
    /**
     * HB-1038: a redelivery of a committed stanza whose bot
     * payload is still pending retries the payload instead of
     * being swallowed by dedup. Returns 'landed' when the
     * payload opened (the pending flag clears, the withheld
     * receipt leaves, and the payload is announced),
     * 'pending' when a pending payload governed this
     * delivery but is still unopened — the caller declines
     * the ack (HB-1035 addendum 25), because the withheld
     * receipt alone never provoked the next redelivery —
     * and false when no pending payload stands, so the
     * ordinary dedup behaviour applies. 'exhausted' is
     * the capped verdict (HB-1038 addendum 8): at the
     * failed-open cap the witnesses clear, a dead letter
     * records the payload, and the withheld receipt
     * leaves here — the caller stops, like on 'landed',
     * so no receipt leaves twice.
     */
    /** Failed bot msmsg opens spent on one payload across both tiers (HB-1038 addendum 8). */
    private botMsmsgFailedAttemptsOf;
    private setBotMsmsgFailedAttempts;
    private deleteBotMsmsgFailedAttempts;
    /** History-processor refusals spent on one chunk across both tiers (HB-609 addendum 105). */
    private historyRefusalCountOf;
    private setHistoryRefusalCount;
    private deleteHistoryRefusalCount;
    /** Primary-commit failures spent on one message across both tiers (HB-609 addendum 145). */
    private commitFailureCountOf;
    private setCommitFailureCount;
    private deleteCommitFailureCount;
    /** Fold a hosted server spelling onto its plain class twin (HB-1038 addendum 12). */
    private foldHostedServerClass;
    /** The sender-namespaced pending-bot key for one stanza (HB-1038 addendum 1). */
    private botPendingKeyOf;
    /**
     * HB-1038 addendum 16 (fix1472): every pending-bot key
     * one stanza's witnesses may sit under — the canonical
     * sender form, the raw form it arrived in, and each
     * linked alternate of both (the uncommitted-record
     * lookup space). A payload pended before the LID<->PN
     * link was learned sits under the pre-link form; the
     * redelivery after the link canonicalises to the other
     * form, so the witness read must consult all of them
     * — the write side alone cannot close this, because
     * the linked form did not exist when the witness was
     * written. Writes land on the canonical key (first)
     * and retire the other forms, like the stamp series.
     */
    private botPendingKeysFor;
    /** Whether any linked form's pending-bot witness stands (fix1472). */
    private botPendingWitnessHas;
    /** Stand the pending-bot witness on the canonical key, retiring the other linked forms (fix1472). */
    private botPendingWitnessSet;
    /** Clear the pending-bot witness under every linked form (fix1472). */
    private botPendingWitnessDelete;
    /** Failed bot opens spent across every linked form's key (fix1472). */
    private botMsmsgFailedAttemptsAcross;
    /** Record failed bot opens on the canonical key, retiring the other linked forms (fix1472). */
    private setBotMsmsgFailedAttemptsAcross;
    /** Clear failed bot opens under every linked form (fix1472). */
    private deleteBotMsmsgFailedAttemptsAcross;
    private retryPendingBotMsmsg;
    /**
     * HB-1034 addendum 4: one embedded message key from
     * sender perspective to receiver perspective. The wire
     * key names the conversation from its author's side —
     * chat is the author's remoteJid (our own address for a
     * 1:1 peer key, the group JID for a group key) and
     * fromMe says the target is the author's own. Read
     * verbatim against receiver-perspective bindings, a
     * peer's honest delete of their own message
     * ({chat: SELF, fromMe: true}) failed the chat binding
     * and the fromMe gate, while a forged receiver-shaped
     * key naming our message passed both. Normalisation:
     * a chat naming us, or already bound to this stanza's
     * chat in any form, becomes the commit chat (a chat
     * naming anywhere else stays verbatim for the binding
     * to refuse); fromMe flips — an author-owned target is
     * not ours, and a target the author does not own is
     * ours exactly when its named author (participant, or
     * the wire chat when no participant rides) is our own
     * address; an absent participant on an author-owned
     * target names the stanza sender, the only author
     * that shape can mean. The id is never touched.
     */
    private normalizeEmbeddedKey;
    /**
     * HB-1034 addendum 4: normalise every embedded key the
     * parsed content carries — reaction/delete/pin keys,
     * the pollVote pollKey, the edit targetMessageKey, the
     * scheduledCallEdit key — plus quoted chats, whose
     * wire remoteJid is sender-perspective the same way.
     * The walk mirrors the send-side key collection
     * (HB-914 addendum 6): bounded, each object once, never
     * into byte payloads, so a key inside a forward or
     * view-once inner normalises exactly like a top-level
     * one. Runs before commit, so the stored record, the
     * bindings and every downstream consumer (the poll
     * service's vote binding included) read one receiver
     * perspective.
     */
    private normalizeEmbeddedKeys;
    /** Whether a payload key's chat names this stanza's chat, in any linked/device form (HB-1034 addendum 1). */
    private payloadKeyChatBound;
    /**
     * HB-1034 addendum 2: a key participant, when present, is
     * the target message's author — a digit user address (or
     * the recorded interop author form), never garbage
     * emitted verbatim for a host to trust as attribution.
     * In a 1:1 chat the only possible authors are the stanza
     * sender and ourselves, so a third party named there is
     * a false attribution the peer crafted. In a group or
     * broadcast any digit author binds (anyone may react to
     * anyone's message); the delete gate narrows further.
     * An absent participant binds as before — the wire omits
     * it for targets whose author the chat already names.
     */
    private payloadKeyParticipantBound;
    /**
     * HB-1034 addendum 1 (reaction half): anyone may react to
     * anyone's message, so the binding is the chat — a
     * reaction key naming another chat is not this stanza's
     * to announce. The id takes the receive identifier cap
     * (HB-982 addendum 84) and the participant the author
     * binding (HB-1034 addendum 2).
     */
    private reactionKeyBound;
    /**
     * HB-1034 addendum 1 (delete half): delete-for-everyone
     * is the author's act — the key must name this chat, a
     * fromMe target only from our own stanza, and in a group
     * the key's participant must be the decrypted sender.
     */
    private deleteKeyBound;
    /**
     * HB-1034 addendum 4: the delete target's authorship
     * against the store. Normalisation makes an honest
     * peer delete and a receiver-shaped forgery naming OUR
     * message indistinguishable by key shape alone — both
     * read {chat: peer, fromMe: false} — so the record the
     * id names is the distinguisher: a peer delete binds
     * only when the stored target is the sender's own
     * inbound message. No record at all leaves the key
     * binding to decide (the peer may delete a message
     * this store never held); a store failure skips the
     * delete surface, exactly as the edit path skips its
     * own on a throwing lookup. Our own stanza never
     * needs the check.
     */
    private deleteTargetAuthorBound;
    /** Announce a decrypted bot msmsg payload as the 'messages.meta-ai' service event (D-1457-A). */
    private announceBotMsmsg;
    /**
     * One decrypt failure (O-1470-A): the failure event fires and the
     * peer's consecutive-failure counter advances; at the threshold
     * the escalation event fires (and keeps firing on later failures
     * of the same run, as before). Facet (a) — answering the failure
     * run with a retry receipt — was deferred in the 3.0.1 batch: the
     * pinned pipeline tests required a decrypt failure to produce no
     * receipt of any kind, and the provider contract then had no
     * session-rebuild primitive. The owner reversed that call on
     * 2026-11-29 and authorised changing the pinned test and spec
     * Bagian 3, and the contract now exposes resetPeer — so at the
     * threshold crossing of a 1:1 run the service recovers in place
     * (recoverPeerSession): bundle first, reset second, retry receipt
     * last. Recovery re-arms at every multiple of the threshold
     * (HB-609 addendum 1): a run whose first recovery attempt could
     * not complete — above all a bundle that could not be built —
     * gets a fresh attempt at the next multiple instead of wedging
     * the conversation for good.
     * Below the threshold the diverged-chain verdict
     * (signal/decrypt-failed, and its MAC kin in
     * noteMacValidationFailure) draws the bundled retry receipt
     * at once without a reset (fix1758, owner order 2026-12-22,
     * superseding the below-threshold silence): waiting for the
     * third consecutive failure acked the first messages away
     * lost, and the in-memory run reset on every restart, so a
     * diverged peer's DM could vanish with no re-send provoked.
     * Failures that never enter this counter (a bot-only stanza,
     * a missing enc node, a rejected plaintext distribution)
     * still produce no receipt of any kind. The retry
     * receipt is not a delivery receipt: it acknowledges nothing —
     * the message was never committed — it only asks the peer to
     * re-send that one message under the rebuilt session. Group runs
     * stop at the escalation: resetPeer preserves group sender-key
     * state by contract, so it cannot rebuild what a group failure
     * lost, and dropping the sender's healthy 1:1 session over a
     * sender-key failure would destroy unrelated state.
     *
     * Awaited by the receive path: the per-sender queue serialises
     * this peer's stanzas, so no later stanza from the peer is
     * decrypted against a half-reset session.
     */
    /**
     * The stanza diagnostics for a state-absent 1:1 decrypt
     * failure (production instrumentation, 2026-12-26).
     * Always present for that verdict class: a stanza with
     * no addressing attr beyond from/type reports the
     * absence itself (altOutcome 'absent', attrKeys naming
     * what did arrive) — withholding diagnostics there made
     * the production payload indistinguishable from an
     * instrumentation gap. Values ride only for the
     * whitelisted addressing attrs, clean-capped like every
     * attr read; every other attr contributes its name only.
     */
    private decryptFailureDiagnostics;
    private noteDecryptFailure;
    /**
     * A post-decryption PARSE failure (HB-609 addendum 2): the
     * plaintext decrypted fine but its content shape is unknown to
     * this layer (for example a content type from a newer client).
     * That is a content failure, not a session failure — it is
     * surfaced on the same failure event for observability, but it
     * never advances the decrypt-failure counter, never escalates
     * and never resets the healthy session or draws a retry receipt:
     * counting it there destroyed a working session every three
     * unknown-shape messages and re-armed the same destruction on
     * every redelivery of the same unparseable content. The id is
     * recorded (addendum 4) because the redelivery itself fails
     * decryption — the ratchet key is already consumed — and must
     * be recognised at the decrypt-failure site, not counted there.
     */
    private noteParseFailure;
    /** The record key for one never-committed message: chat + canonical sender + id (HB-609 addendum 4, HB-700). */
    private uncommittedMessageKeyOf;
    /**
     * The key a never-committed record is WRITTEN under (HB-609
     * addendum 34): for a 1:1 chat the chat component and the
     * sender component are the same peer in two spellings — the
     * stanza's raw chat form and the canonical sender form — and
     * keying the record by the raw chat plus the canonical sender
     * produced a MIXED key no lookup form ever regenerates (the
     * lookup walks same-form pairs), so when the LID<->PN link was
     * already known at first delivery the record was invisible and
     * the redelivery struck a healthy session. Writing both
     * components under the canonical form mirrors the lookup: the
     * canonical pair is always among the forms it consults, and a
     * record written before the link was learned still matches,
     * because at that time canonical and raw were the same form
     * (addendum 26). Group and broadcast chats keep the chat
     * component verbatim — there the chat is not the sender.
     */
    private uncommittedRecordKeyOf;
    /**
     * Every record key form of one never-committed message (HB-609
     * addendum 26): the canonical sender form, the raw form the
     * stanza arrived in, and the other linked form whenever the
     * identity map links one. A first delivery recorded before the
     * LID<->PN link was learned sits under the raw form; a
     * redelivery after the link lands canonicalises differently,
     * so the lookup must consult all of the forms — the record side
     * alone cannot close this, because the linked form did not
     * exist when the record was written. For a 1:1 chat the chat
     * component is the sender form itself, so it varies with the
     * sender form, exactly like dedupKeysFor; for a group the chat
     * is fixed and only the sender component varies.
     */
    private uncommittedMessageKeysFor;
    /** A parse- or commit-failure record exists under ANY linked form of this message (HB-609 addendum 26). */
    private uncommittedFailedHas;
    /**
     * A never-committed record that a re-encryption CAN recover
     * (HB-609 addenda 42 and 43): the commit threw, or the decrypt
     * timed out after possibly consuming the key — in both cases the
     * content was sound and only the recovery signal was lost. A
     * parse-failure record alone is NOT recoverable this way:
     * re-encrypting unparseable content reproduces the same parse
     * failure, so it draws no receipt (addendum 4).
     */
    private uncommittedRecoverableHas;
    /**
     * A pre-decrypt VALIDATION failure (HB-609 addendum 3): the
     * engine rejected the stanza before touching session state
     * (unknown ciphertext kind, empty/non-bytes body). Like a parse
     * failure, it is surfaced on the same failure event for
     * observability, but it never advances the decrypt-failure
     * counter, never escalates and never resets the healthy session
     * or draws a retry receipt: counting it there reset a working
     * session every three malformed stanzas, and the following valid
     * message then failed against the deleted session.
     */
    private noteValidationFailure;
    /**
     * A validation-class MAC failure (HB-609 addendum 79):
     * surfaced like a validation failure, but counted for
     * PERSISTENCE on its own per-channel run. One MAC failure
     * is a content failure (transit corruption, a buggy
     * sender) and must never strike — that is the addendum 35
     * premise this accounting preserves. A stored chain that
     * has diverged from the peer's fails the MAC of EVERY
     * following genuine message, though, and the validation
     * branch alone wedged that channel forever: no strike, no
     * escalation, no receipt, no recovery signal. Below the
     * threshold a 1:1 channel now draws the bundled retry
     * receipt at once (fix1758) so the peer rebuilds and
     * re-sends instead of the message acking away lost. At the
     * escalation threshold of consecutive MAC failures the
     * run therefore joins the strike path's outcome — the
     * escalation event fires, and a 1:1 (or broadcast poster)
     * channel runs the same bundle-first recovery as a
     * strike crossing, re-arming at every multiple of the
     * threshold. A group channel stops at the escalation,
     * exactly like a group strike run: resetPeer preserves
     * sender-key state by contract, so the escalation event
     * is the host's recovery surface for the diverged
     * sender-key chain. A successful decrypt breaks the run
     * (the success site deletes the count beside the strike
     * count), so transit corruption interleaved with
     * successes never reaches the threshold.
     */
    private noteMacValidationFailure;
    /**
     * A group sender-key LOAD-phase failure (HB-609 addendum
     * 83): surfaced like a validation failure, but counted
     * for PERSISTENCE on its own per-channel run, mirroring
     * the MAC accounting (addendum 79). The load-phase codes
     * stay out of the strike counter — they say nothing
     * about the sender's 1:1 session, and counting them
     * there manufactured the false 1:1 resets addendum 7
     * removed — but the plain validation surface also
     * removed the escalation event, which is the host's
     * group-recovery surface: a distribution that never
     * landed (or a slot that stays corrupt) wedged the
     * group channel forever behind per-message events. A
     * persistent run therefore escalates — escalation only,
     * never a reset: resetPeer preserves sender-key state
     * by contract, so rebuilding the group chain is the
     * host's step, exactly like a group strike run. Absent
     * state escalates at every multiple of the threshold
     * (a distribution still in flight is the transient
     * case, and the watchdog-inversion decline keeps it
     * out of this count); corrupt state is the
     * deterministic family and escalates at the first
     * failure. A successful decrypt breaks the run at the
     * same site that breaks the MAC run.
     */
    private noteGroupLoadPhaseFailure;
    /**
     * HB-609 addendum 121: the ack verdict for a group
     * load-phase failure spends the MESSAGE's decline
     * budget, not the channel run's. The run conflated a
     * redelivery of one message with distinct messages:
     * in a burst ahead of the distribution, the third
     * distinct message acked away although it had never
     * been redelivered once, and the ack-away point sent
     * the sender no signal and left no dead letter. Each
     * message now declines while its own budget lasts;
     * at the ack-away point the sender draws the
     * participant-named recovery receipt (the addendum 89
     * machinery, stamp-capped) and the message
     * dead-letters once, observably. Returns true when
     * the stanza declines its ack.
     */
    private groupMacDeclines;
    private groupSignatureDeclines;
    private groupLoadPhaseDeclines;
    private transientInfraDeclines;
    private spendGroupDeclineBudget;
    /**
     * A group signature failure (HB-609 addendum 117):
     * surfaced like a validation failure, but counted for
     * PERSISTENCE on its own per-channel run, mirroring the
     * MAC accounting (addendum 79). One signature failure
     * is a content failure and must never strike — that is
     * the addendum 28 premise this accounting preserves. A
     * stored signing key diverged from the sender's fails
     * the signature of EVERY following genuine group
     * message, though, and the plain validation surface
     * wedged that channel forever: no run, no escalation,
     * no recovery signal, and the genuine re-distribution
     * that heals the stored key was never provoked. At the
     * escalation threshold of consecutive signature
     * failures the escalation event therefore fires — the
     * host's group-recovery surface, exactly like a group
     * load-phase run — and re-arms at every multiple. A
     * successful decrypt breaks the run at the same site
     * that breaks the MAC run.
     */
    private noteGroupSignatureFailure;
    /**
     * Threshold recovery for one 1:1 peer (O-1470-A facet a): build
     * the recovery bundle FIRST, drop the stale session and identity
     * pin via resetPeer SECOND, and publish the retry receipt for the
     * crossing message LAST. The receipt carries the fresh session
     * material (HB-609): a `<retry>` child, our `<registration>` id,
     * and a `<keys>` bundle built from our own current pre-key
     * bundle — so a conforming peer builds a NEW session from that
     * material and re-sends as a pre-key message. A BARE receipt
     * could never do that: with no bundle and no registration
     * mismatch, the peer re-sends under its existing session
     * (msg-type), and the only session that could decrypt that is
     * the one resetPeer just deleted.
     *
     * The bundle-first order is the HB-609 addendum 1 fix: the bundle
     * is built from OUR OWN key material and does not depend on the
     * peer session, so building it before the reset costs nothing —
     * and if it cannot be built (our own signed pre-key is corrupt,
     * say — exactly the state in which recovery matters most), the
     * reset must NOT happen: the surviving session is the only one
     * that can still decrypt the peer's re-sends, and destroying it
     * in exchange for a bare receipt wedged the conversation
     * permanently. A bundle failure therefore aborts the attempt —
     * no reset, no receipt — and surfaces on
     * 'messages.session-reset-failed' with code
     * 'messages/recovery-bundle-unavailable', never as a throw out
     * of the receive path. If the reset itself fails, no receipt is
     * sent either — asking for a redelivery we cannot yet accept
     * would only burn the peer's re-send — and the failure surfaces
     * on the same event. Either way the attempt is not the last
     * chance: noteDecryptFailure re-arms recovery at every multiple
     * of the threshold, so a later failure in the same run retries
     * the whole sequence. A retry receipt whose send itself fails
     * surfaces on 'messages.receipt-failed', like every other
     * receipt send.
     */
    private recoverPeerSession;
    /**
     * Recovery for a LOAD-PHASE failure (HB-609 addenda 27, 29,
     * 33): the bundled retry receipt WITHOUT the reset and without
     * an escalation. The peer's session (or our key material) is
     * simply absent, so there is nothing to reset — the receipt's
     * fresh bundle is what lets the peer build a new session and
     * re-send. A bundle that cannot be built aborts the attempt
     * on the same observable event the threshold recovery uses;
     * the peer's next message retries the whole answer.
     */
    /**
     * Absent-session alternate-form recovery (production
     * 2026-12-27): the canonical slot and the stanza's claimed
     * alternate slot both proved sessionless for a 1:1 ratchet
     * stanza (the owner DM shape: LID-addressed, sender_pn
     * naming the phone form, encType msg, altOutcome
     * decrypt-failed:signal/no-session:<pn slot>). The plain
     * load-phase retry receipt — addressed to the raw
     * device-spelled LID chat form — provoked no pre-key
     * re-send across repeated production attempts, and nothing
     * else ever built a session or learned the link, so every
     * later message repeated the verdict. This recovery, in
     * order: fetch the claimed form's bundle from the server
     * (the send path's own encrypt iq, failure-TTL included),
     * establish the claimed slot from it WITHOUT any pin reset
     * (an identity-changed refusal aborts establishment — the
     * standing pin is never surrendered to a stanza claim,
     * unlike the send path's server-bundle reinstall recovery),
     * learn the link through linkAltClaim (never displacing an
     * established mapping, announced only when accepted), and
     * address the bundled retry receipt to the claimed account
     * form so the peer rebuilds and re-sends as a pre-key
     * message. A fetch or establishment failure still sends
     * that receipt; the link is learned only after a bundle
     * actually established. Bounds: one attempt per pair per
     * cooldown, a global per-minute ceiling, in-flight dedup —
     * a suppressed attempt falls back to the plain load-phase
     * receipt to the raw chat form, exactly as before.
     */
    private recoverAbsentAlternateSession;
    private sendLoadPhaseRecoveryReceipt;
    /**
     * Publish one retry receipt, surfacing a failed send on its
     * own event. A broadcast recovery names the poster in
     * `participant` (HB-609 addendum 60), mirroring the
     * broadcast delivery receipt (HB-696 addenda 1/2): the
     * receipt is addressed to the broadcast chat, and without
     * the participant the server cannot attribute the recovery
     * ask to the poster whose session it rebuilds.
     */
    private sendRetryReceipt;
    /**
     * Build the session material a recovery retry receipt carries
     * (HB-609): our registration id, one fresh one-time pre-key, our
     * signed pre-key and our identity key, in the recorded retry
     * receipt shape — a `<retry>` child (count = the per-message
     * retry stamp, HB-609 addendum 69), a `<registration>` child holding the
     * registration id as 4 big-endian bytes, and a `<keys>` child
     * with `type` / `identity` / `prekey` / `skey` elements (key ids
     * as 3 big-endian bytes, public keys in their raw 32-byte form).
     * A `<device-identity>` element is stamped only when the creds
     * carry the account's opaque device-identity blob
     * (accountDetails); this service has no other source for it.
     * Every value is shape-guarded before it is stamped; any failure
     * or malformed value answers undefined and the caller aborts the
     * recovery attempt without touching the session (HB-609
     * addendum 1) — this never throws.
     */
    private buildRecoveryReceiptContent;
    /**
     * Answer a retry receipt: the peer reports it could not decrypt a
     * message and asks for it again.
     *
     * v3-defined shape (the retry-receipt wire shape is NOT yet verified
     * against the real protocol — see WORKLOG): a `receipt` stanza with
     * `type: 'retry'` and `id` the undecryptable message's id. Group
     * form: `to` the group, `participant` (or `from`) the requesting
     * member. 1:1 form: `from` the peer, with `to` either absent or our
     * own JID (the server-routed form).
     *
     * The group request is honoured only for members the local delivery
     * record already lists for the group: handing the sender key to
     * anyone else would let a non-member decrypt the group. A member
     * whose record was lost (e.g. restart) gets the distribution again
     * on the next group send instead.
     *
     * A 1:1 request is answered from the store (spec Bagian 10): the
     * stored content is re-sent under the same message id with fresh
     * encryption, carrying the stored envelope (view-once version,
     * message secret, AI label, secure-meta label) so the re-send is
     * the same message, not a plain one (HB-533 addendum). Re-sends per message are capped; a message that is
     * not in the store, or a request beyond the cap, is answered with a
     * structured 'messages.retry-not-found' event, never silence.
     *
     * A 1:1 receipt may also carry the peer's fresh session bundle
     * (`<registration>` + `<keys>` children, the shape the recovery
     * receipt of HB-609 stamps in the opposite direction): the bundle
     * is injected via processPeerBundle before the re-send, so the
     * re-send leaves as a pre-key message under the fresh session
     * (HB-614). A receipt of type 'mediaretry' is not answered here
     * at all — it is surfaced as 'messages.media-update' (HB-623).
     */
    /**
     * Emit on the shared service bus through the bound snapshot
     * (HB-1004 addendum 154), settling the host result like
     * busEmit (HB-676 addendum 80): reading a fresh `emit` off
     * the bus per call let a throwing getter swallow announces
     * behind a landed commit, and an async host emit orphaned
     * its rejection here too.
     */
    private emitService;
    /**
     * Surface a non-retry receipt stanza as 'message-receipt.update'.
     * Only the attributes this layer already reads on receipts are
     * carried (id, chat, type, participant); a stanza without an id or
     * an addressable chat is not an event.
     */
    /**
     * HB-723 addendum 10: whether a receipt/mediaretry
     * participant may be surfaced for this chat. On a 1:1
     * user chat the only possible authors are the chat
     * peer and ourselves — a third-party participant is a
     * false attribution the stanza crafted, and it used
     * to ride out verbatim on the strength of the digit
     * shape alone. Group, broadcast and channel chats
     * keep the digit binding: any member may be named
     * there.
     */
    private receiptParticipantBound;
    private emitReceiptUpdate;
    /**
     * Surface a `mediaretry` receipt as 'messages.media-update'
     * (HB-623): the peer could not decrypt our media and the server
     * is asking for a re-upload. The declared event was never
     * emitted — the receipt fell through to the generic
     * 'message-receipt.update' and the `<rmr>` child was never read,
     * so the host got no actionable signal. The parsed update
     * carries the message id, the chat, the participant when
     * present, and the `<rmr>` child's string attributes plus its
     * raw content bytes when present, all shape-guarded. No
     * re-upload API is built here: re-uploading is a later design
     * decision; this only restores the observable signal.
     */
    private emitMediaRetryUpdate;
    /**
     * The chain key of one retry receipt (HB-885 addendum 1): the
     * requesting peer. A 1:1 receipt names the peer in `from`; a
     * group receipt names the group in `from` (or `to`) and the
     * requesting member in `participant` — the member is the peer
     * whose charge/refund bookkeeping serialises, so the member
     * keys the chain, with the group as the fallback when no member
     * is named. A receipt with no usable address at all shares the
     * overflow chain.
     */
    private retryChainKeyOf;
    /**
     * Queue one retry receipt on its peer's chain (HB-885
     * addendum 1): receipts from the same peer run strictly in
     * arrival order (the HB-614 addendum 5 atomicity), receipts
     * from other peers are never delayed behind this peer's
     * backlog. A peer whose chain is at its depth cap has the
     * receipt dropped observably; peers arriving while the chain
     * map itself is at budget share the overflow chain, exactly
     * like the receive queues (HB-540 / HB-742) — and the shared
     * overflow chain itself is capped at the same depth, with the
     * same observable drop (HB-885 addendum 2).
     */
    private enqueueRetryReceipt;
    private handleRetryReceipt;
    /** Dedup membership across both tiers (HB-826). */
    private dedupHas;
    /** Record a dedup key in the primary tier, superseding any evicted-tier copy. */
    private dedupSet;
    /** Mark dedup keys announced (HB-698 addendum 33): their upsert (or bot announce) has left. */
    private markAnnounced;
    /**
     * Clear the durable announcePending marker once an
     * announce completes (HB-698 addendum 47): the commit
     * writes the marker, so a process death between commit
     * and announce leaves durable evidence the redelivery
     * can owe the announce from — the in-memory owe and
     * commit-failure records alone died with the process
     * and the committed message was receipted away
     * unannounced after a restart. Best-effort like the
     * bot-pending flag: a failed clear leaves the marker
     * standing, and the in-memory announcedKeys guard
     * still prevents a duplicate announce in this process.
     */
    private clearAnnouncePending;
    /**
     * Record an announce a post-commit dispose check is
     * about to skip (HB-698 addendum 33). A full announce
     * already marked announced is never re-owed; a
     * content-stage entry (upsert gone, hook skipped) is.
     */
    private recordAnnounceOwed;
    /**
     * Synthesize an owed announce from the durable
     * announcePending marker when the in-memory owe is
     * gone (HB-698 addendum 47, extended by addendum
     * 51): the owe is a single-tier bounded map while
     * dedup is two-tier, so an evicted owe left every
     * dedup branch but the early one receipting a
     * committed, marker-carrying record away
     * unannounced. Every dedup branch calls this
     * before discharging. The durable lookup walks the
     * linked spellings of the chat (the post-decrypt
     * branch reaches its dedup hit precisely through a
     * form the early lookup could not name), and only
     * a sender-matched inbound record still carrying
     * the marker owes — a normally announced record
     * never carries it. A store read that throws
     * synthesizes nothing (the HB-703 precedent).
     */
    private synthesizeAnnounceOwedFromMarker;
    /**
     * Discharge an owed announce on the redelivery dedup
     * caught (HB-698 addendum 33): the committed record is
     * announced exactly as the original delivery would
     * have — receipt (when still owed), upsert, interop,
     * bot payload, reaction/delete, edit, content hook —
     * instead of the receipt-only swallow that lost the
     * message for the host. Returns true when an owed
     * entry governed this delivery. A bot payload already
     * attempted and still pending is left to
     * retryPendingBotMsmsg, which owns its receipt.
     */
    private replayAnnounceEffects;
    private dischargeAnnounceOwed;
    /** Parse-failure record membership across both tiers (HB-609 addendum 9). */
    private parseFailedHas;
    /** Record a parse-failed id in the primary tier, superseding any evicted-tier copy. */
    private parseFailedSet;
    /** Commit-failure record membership across both tiers (HB-609 addendum 10). */
    private commitFailedHas;
    /** Record a commit-failed id in the primary tier, superseding any evicted-tier copy. */
    private commitFailedSet;
    /** Timed-out record membership across both tiers (HB-609 addendum 5 facet 2). */
    private timedOutHas;
    /** Record a timed-out id in the primary tier, superseding any evicted-tier copy. */
    private timedOutSet;
    /** Decrypt-failure strike count across both tiers (HB-609 addendum 9). */
    private decryptFailureCountOf;
    private setDecryptFailureCount;
    private deleteDecryptFailureCount;
    /** MAC-failure persistence count across both tiers (HB-609 addendum 79). */
    private macFailureCountOf;
    private setMacFailureCount;
    private deleteMacFailureCount;
    /** Per-message group decline count across both tiers (HB-609 addendum 121). */
    private groupDeclineCountOf;
    private setGroupDeclineCount;
    private deleteGroupDeclineCount;
    /** Group load-phase persistence count across both tiers (HB-609 addendum 83). */
    private groupLoadFailureCountOf;
    private setGroupLoadFailureCount;
    private deleteGroupLoadFailureCount;
    /** Group signature-failure persistence count across both tiers (HB-609 addendum 117). */
    private groupSignatureFailureCountOf;
    private setGroupSignatureFailureCount;
    private deleteGroupSignatureFailureCount;
    /** Retry re-send count across both tiers (HB-825). */
    private retryCountOf;
    /** Retry-receipt stamp across both tiers (HB-609 addendum 87). */
    private retryStampOf;
    private setRetryStamp;
    private deleteRetryStamp;
    /** Load-phase recovery cap verdict across both tiers (HB-1038 addendum 10). */
    private recoveryReceiptExhaustedHas;
    private recoveryReceiptExhaustedSet;
    /** Base-key snapshot across both tiers (HB-609 addendum 87). */
    private retryBaseKeySnapshotOf;
    private setRetryBaseKeySnapshot;
    private deleteRetryBaseKeySnapshot;
    private setRetryCount;
    private deleteRetryCount;
    /** Bundle-injection budget consumption across both tiers (HB-614 addendum 10). */
    private bundleInjectionCountOf;
    private setBundleInjectionCount;
    private deleteBundleInjectionCount;
    /** Bundle-injection budget consumption across every linked form (HB-614 addendum 23, fix1452). */
    private bundleInjectionCountFor;
    /** Write the bundle-injection count onto the canonical key, canonicalising the other linked forms away (HB-614 addendum 23). */
    private setBundleInjectionCountFor;
    /**
     * Return one bundle-injection budget unit to a peer (HB-614
     * addendum 7): a counted unit is returned when the re-send the
     * injection enabled SUCCEEDED, so a peer whose session keeps
     * being rebuilt by successful recoveries never runs dry over a
     * long service lifetime. Refunding also re-arms the exhaustion
     * announcement for the next episode. HB-614 addendum 23
     * (fix1452): the refund follows the canonical key across
     * linked forms, like the charge.
     */
    private refundBundleInjectionFor;
    /**
     * Consume one bundle-injection budget unit for a peer (HB-614
     * addendum 6): true while the peer is under
     * MAX_RETRY_BUNDLE_INJECTIONS. The budget is deliberately
     * separate from the re-send cap — the addendum-1 rule (inject
     * before the store lookup, because distribution ids are never
     * in the store) still holds; what changes is that a flood of
     * bundle-carrying receipts can no longer rebuild the session
     * without bound. A refusal is announced once per episode
     * (HB-614 addendum 7). HB-684 addendum 8 (fix1384): the
     * budget keys on the class-qualified canonical name — the
     * bare peer name shared one budget (and its exhausted flag)
     * between a phone-number peer and an unlinked LID peer of
     * the same digits. HB-614 addendum 23 (fix1452): the count
     * reads the maximum across linked forms and writes
     * canonically, so a link learned mid-series cannot open a
     * second injection budget beside the spent one.
     */
    private tryConsumeBundleInjectionFor;
    /**
     * Charge one retry-cap unit across the linked key
     * set (HB-1045 addendum 6, fix1450; HB-555 facet 4,
     * fix1451): the count is the maximum any linked
     * form reached, written onto the canonical key
     * with the other forms canonicalised away, like
     * setDecryptFailureRun. Keying the charge on the
     * arrival-time canonical name alone let a link
     * learned mid-series open a second full budget
     * beside the spent one — ten re-send frames
     * against a five-unit cap.
     */
    private chargeRetryCountAcross;
    /**
     * Undo one retry-cap charge (HB-614 addendum 2): the
     * handler charged exactly one unit, so the undo
     * decrements the CURRENT count by one (floor 0)
     * instead of restoring the pre-charge snapshot
     * (HB-885 addendum 9). A hop abandonment breaks the
     * chain serialisation: a redelivery handler can
     * charge the same key while the abandoned handler is
     * still in its slow phase, and the abandoned
     * handler's blind snapshot restore erased that
     * concurrent charge — six re-send frames escaped a
     * five-unit cap. Decrementing only this handler's
     * own unit keeps every concurrent charge standing,
     * exactly like refundBundleInjection. The
     * countBefore snapshot stays in the signature as
     * the callers' record of the charge they made.
     * HB-1045 addendum 6: the current count is the
     * maximum across the linked keys and the undo
     * lands on the canonical key, so a charge made
     * before a mid-series link is undone where the
     * series now lives.
     */
    private restoreRetryCountAcross;
    /**
     * The registration id a retry receipt stamps as a bare
     * `<registration>` child, outside any `<keys>` bundle
     * (HB-614 addendum 12): the peer's registration id as
     * big-endian bytes. Shape-guarded like the bundle parser —
     * any malformation answers undefined; this never throws.
     */
    private parseRetryReceiptRegistrationId;
    /**
     * Persist the group's delivery record as the provider's
     * holder snapshot (HB-1044 addendum 1): the record is the
     * departure-detection baseline, and keeping it only in
     * service memory meant a restart forgot every holder — a
     * member who left while the service was down was never
     * detected and kept decrypting under the unrotated chain.
     * The snapshot carries the chain key id, the current
     * holders and the previous chain's owed set, exactly the
     * record's shape. A provider without the surface resolves
     * through the no-op stand-in; a real persistence failure
     * propagates structured so the caller can fail closed.
     */
    private persistHoldersSnapshot;
    /**
     * Hydrate the group's delivery record from the persisted
     * holder snapshot on first group use (HB-1044 addendum 1):
     * after a restart the in-memory record is empty, and the
     * snapshot is the only memory of who held the chain before
     * the restart — without it the shrink comparison in
     * ensureGroupDistributionLocked has no baseline and a
     * departure during downtime never rotates. The snapshot is
     * shape-validated here (the provider is host-supplied): a
     * malformed snapshot is a structured refusal, never a
     * silently trusted baseline. A transient load failure
     * answers no record and leaves the group unhydrated, so
     * the next group use retries the load.
     */
    private hydrateHoldersRecord;
    private loadHoldersRecord;
    /**
     * Whether an alternate-form fallback slot may attempt a 1:1
     * decrypt (HB-1039 addendum 1): a pre-key message succeeding
     * in a slot that holds no session can only do so by
     * building a fresh session and TOFU-pinning the envelope
     * identity under that alternate form — exactly the
     * unverified pin write the fallback must never perform, and
     * the bypass that let a new identity slip past the
     * canonical slot's trust refusal. A slot that already holds
     * a session carries its own pin, so its trust check speaks
     * for the attempt and no new pin is written. Ratchet
     * messages never stage a pin, so they are ungated. Without
     * the introspection surface the slot's state cannot be
     * proven, and a pre-key fallback is refused outright.
     */
    private fallbackSlotMayDecrypt;
    /**
     * Read the stored session's introspection facts for a peer,
     * guarded (HB-614 addendum 12 / HB-905): a signal provider
     * that cannot answer (a throwing store read inside the
     * engine, an unconnected provider) degrades to "no evidence"
     * — the recovery checks below act only on positive evidence
     * of staleness, never on a failed read.
     */
    private peerSessionInfoGuarded;
    /**
     * Every session slot a retry receipt's evidence speaks for
     * (HB-1045): the canonical per-device slot, its legacy bare
     * name, and the peer's alternate address forms at the
     * receipt sender's device (per-device slot + legacy name
     * each). HB-1045 addendum 1 widened the stale-registration
     * reset to this set — a session established under the linked
     * LID form sat outside the canonical+legacy pair and kept
     * serving re-sends after the reset. HB-1045 addendum 2 puts
     * the base-key snapshot/reset on the same set: a session
     * living only in the alternate-form slot was never
     * snapshotted, so the stuck-ratchet guard never reset it.
     * The requester is named the way the group branch names it
     * (participant, else from); other devices of the account
     * keep their own evidence and are not condemned by this
     * device's receipt.
     */
    private sessionCandidatesFor;
    /**
     * Reset a peer's stored session when a bundle-less retry
     * receipt proves it stale (HB-614 addendum 12): the receipt
     * carries a bare `<registration>` — the peer reinstalled and
     * stamps its NEW registration id — while the session we hold
     * was established under a DIFFERENT, non-zero one. The donor
     * behaviour is deleteSession on exactly this mismatch; the
     * reset here is the v3 equivalent (session + identity pin,
     * HB-570). A receipt WITH a bundle never reaches this check:
     * the bundle path rebuilds the session itself. A stored
     * registration of 0 (or no stored session at all) is no
     * evidence — nothing is reset. The reset is best-effort: if
     * it fails, the stale session stays and the caller's re-send
     * runs under it exactly as before, so a broken reset surface
     * never becomes a new failure mode for the receipt path.
     *
     * Deleting alone would lock the peer out (the architecture
     * note on the entry): this service's send path never fetches
     * a bundle from the server, so the re-send after a successful
     * reset fails 'messages/no-session' — which the callers
     * already roll back (the cap charge is restored) and surface
     * as 'messages.retry-unresolvable', the correct diagnosis:
     * the session is now CLEAN, and the next receipt the peer
     * sends — carrying the bundle its reinstall minted — is
     * answered by injecting that bundle and re-sending under the
     * rebuilt session.
     */
    /**
     * Inject a retry receipt's bundle, recovering from an
     * identity change (HB-614 addendum 20): a peer that
     * reinstalled sends a complete bundle whose identity key
     * the stored pin refuses ('signal/identity-changed') —
     * the injection used to swallow that refusal and the
     * re-send went out under the stale session only the old
     * peer could read, burning the whole cap before the
     * limit-branch reset. The engine names resetPeer as the
     * recovery, so on the engine's identity-changed
     * refusal — positive evidence of an identity change
     * from a bundle that already passed signature
     * validation (HB-614 addendum 22) — every session
     * candidate is reset (the stale-registration reset's
     * own candidate set, HB-1045) and the bundle is
     * injected once more, before the caller's re-send.
     * Any other injection failure keeps the historical
     * verdict (no injection, the existing path runs); a
     * failed reset is best-effort and the single
     * re-injection simply meets the pin again. Answers
     * whether the bundle landed.
     */
    private injectRetryBundle;
    private resetPeerOnStaleRegistration;
    /**
     * The base-key collision guard for 1:1 retry receipts
     * (HB-905): at BASE_KEY_CHECK_RETRY the stored session's base
     * key is snapshotted for this (peer, message) series; at
     * every higher count the current base key is compared — a
     * peer whose session was genuinely rebuilt in the meantime
     * answers under a NEW base key, so a snapshot that still
     * matches proves the ratchet never moved and every re-send
     * went out under the same broken session state. The session
     * is reset (and the snapshot dropped) so the NEXT retry can
     * rebuild it — the current re-send still runs, exactly as
     * the donor's deleteSession lets its own flow continue. A
     * missing session or an unreadable record is no evidence and
     * never resets.
     */
    /**
     * Snapshot the stored session's base key at the check retry
     * (HB-905, `BASE_KEY_CHECK_RETRY = 2` — the donor's check
     * point; addendum 5: at the first conclusive read at or
     * past it): the reset itself is deferred to the retry-limit
     * branch, but the evidence must be captured while the loop
     * is still running — by the time the cap is spent the
     * session may already be gone and there is nothing left to
     * compare. A missing session reads as "no evidence" and
     * snapshots nothing; this never throws.
     */
    private snapshotRetryBaseKey;
    /**
     * Reset a session whose stored base key never changed across
     * the retry loop (HB-905, deferred form): called only from
     * the retry-limit branch, when the loop is over and no
     * further re-send of this message will run. A snapshot that
     * equals the current base key proves the ratchet never
     * rebuilt across the whole series — the session is reset so
     * the next message starts fresh; a changed base key, or no
     * snapshot at all, means the session did rebuild (or was
     * never observed stuck) and nothing is reset. A conclusive
     * read spends the snapshot — one reset per loop, never
     * more — but an inconclusive one keeps it (HB-905
     * addendum 4). Best-effort: a reset that throws leaves the
     * session as it was.
     */
    private resetPeerOnStaleBaseKey;
    /**
     * Parse the session bundle a 1:1 retry receipt may carry
     * (HB-614): a `<registration>` child (the peer's registration id
     * as big-endian bytes) and a `<keys>` child holding `identity`,
     * `skey` (id + value + signature) and a one-time pre-key under a
     * `prekey` (or `key`) element, each key id as big-endian bytes
     * and each public key in raw 32-byte (or 0x05-prefixed 33-byte)
     * form. Every field is shape-guarded — plausible byte lengths
     * only — and any malformation answers undefined (ignore the
     * bundle, fall through to the existing path); this never throws.
     */
    private parseRetryReceiptBundle;
    /** One <keys> candidate of a retry-receipt bundle; undefined when this candidate does not parse whole (HB-609 addendum 46). */
    private parseRetryReceiptKeys;
    /**
     * HB-609 addendum 142 (fix1471): retract every
     * inbound dead-letter entry this commit heals — the
     * entry names the same message id, a chat form of
     * the commit chat, and a participant the commit's
     * sender matches across address forms. The entry
     * was announced when it landed, so its removal is
     * announced the same way (the HB-614 addendum 9
     * discipline): a host correlating the list with
     * the event stream learns the message arrived
     * after all instead of chasing a healed loss.
     * Entries without a participant are outbound
     * records; an inbound commit never retracts them.
     */
    private retractDeadLettersForCommit;
    /** Remove the most recent dead-letter record matching a chat, content reference and error code (HB-614 rollback). */
    private dropDeadLetter;
    /** Group branch of handleRetryReceipt: re-send the sender-key distribution to a recorded member. */
    private handleGroupRetryReceipt;
    /**
     * Send read receipts for messages present in the store. Ids with no
     * committed message are skipped; the return value is the number of
     * receipts actually sent, so the skip stays observable. With an
     * asynchronous store (HB-676 addendum 28) the count settles
     * asynchronously and a Promise of it is returned instead — an
     * unawaited read used to fabricate a receipt for a message that
     * was never shown to exist.
     */
    readMessages(chatId: string, ids: string[]): number | Promise<number>;
    /** Structured chat+id key for the ack-rejection tables (HB-1043), the retry-key discipline: a separator join would let one chat+id pair alias another. */
    private ackRejectionKey;
    /**
     * Parked ack rejections across both tiers (HB-1043
     * addendum 5), per frame since addendum 36: the park
     * held ONE rejection per chat+id, so a second frame's
     * parked rejection overwrote the first frame's and
     * that verdict vanished unsurfaced — while
     * takePendingAckRejection was already built to
     * surface several frames oldest-first. Each key now
     * holds its parked rejections keyed by frame (a
     * re-park of the same frame replaces its own slot),
     * bounded to the newest frames.
     */
    private pendingAckRejectionList;
    private pendingAckRejectionSet;
    private pendingAckRejectionDelete;
    /** Drop the parked rejections of one frame (or every frame at or below a bound), keeping the other frames parked. */
    private pendingAckRejectionRemoveFrames;
    /** Surfaced-rejection frame mark across both tiers (HB-1043 addendum 5). */
    private surfacedAckRejectionGet;
    private surfacedAckRejectionSet;
    private surfacedAckRejectionDelete;
    /**
     * Whether a commit for this chat+id is in flight
     * RIGHT NOW (HB-1043 addendum 33): the lookup's
     * failure paths judge parking on a fresh read, not
     * the snapshot taken before the store await — a
     * commit that landed during the lookup consumed the
     * park (or surfaced the rejection) at its commit
     * point, and re-parking from the stale snapshot
     * resurrected a verdict no commit point would ever
     * consume again.
     */
    private commitInFlightNow;
    /**
     * Park a rejection under every lookup form that has
     * not already surfaced this frame (HB-1043
     * addendum 33): a form whose surfaced mark already
     * names the frame must not regain a park the commit
     * point would surface a second time.
     */
    private parkAckRejections;
    /** Distribution error-ack tombstone across both tiers (HB-1043 addendum 15). */
    private distributionAckRejectedHas;
    private distributionAckRejectedSet;
    private distributionAckRejectedDelete;
    /** Outbound flush count across both tiers (HB-1043 addendum 5). */
    private ackFlushCountGet;
    private ackFlushCountSet;
    /** Clean-acked flush count across both tiers (HB-1043 addendum 28). */
    private ackCleanFrameGet;
    private ackCleanFrameSet;
    /** The attempt-order key for one member device under one chain (HB-1043 addendum 53): the canonical account name folds linked spellings, the device index keeps one account's devices apart. */
    private distributionAttemptKey;
    /** Distribution ack tracking across both tiers (HB-1043 addendum 5). */
    private distributionAckTrackingGet;
    private distributionAckTrackingSet;
    private distributionAckTrackingDelete;
    /** Register one in-flight outbound commit's chat+id keys (HB-1043 addendum 5); the returned token owns the registration. Addendum 21: the token carries its generation — a token whose send wedged past disposal used to survive the restart and let a frame-0 ack park against a commit that no longer exists, surfacing a false rejection on the next healthy send. */
    private markAckCommitInFlight;
    private unmarkAckCommitInFlight;
    /**
     * Surface one server ack rejection (HB-1043): the dead letter
     * lands first, then the event, so a host hearing the event
     * already finds the entry in deadLetters(). A rejection
     * surfaces once per chat+id — a repeated ack finds the
     * surfaced mark and records nothing twice. The stored
     * record itself stands: it is the host's resend source,
     * and only the server's verdict is new information.
     */
    private surfaceAckRejection;
    /**
     * Surface a flushed frame's rejection when no commit
     * point will ever consume it (HB-1043 addendum 20): the
     * commit already settled — failed after the send, or its
     * record was evicted — so the record (and with it the
     * content) is gone. The verdict still surfaces as event
     * + dead letter; the dead letter carries the empty-text
     * content floor recordDeadLetter itself uses for
     * unreadable content, because the rejection — not a
     * fabricated content — is the fact being recorded. The
     * chat named is the lookup form whose flush count proves
     * the frame, so the surfaced mark lands on the forms a
     * repeated ack will consult.
     */
    private surfaceOrphanedAckRejection;
    /**
     * Consume parked ack rejections at the outbound commit
     * (HB-1043): an ack may have arrived while the commit was
     * still in flight, before any record existed for the ack
     * handler's lookup to find. HB-1043 addendum 4: the
     * commit takes every parked rejection stamped at or
     * before this frame's index, oldest frame first — a
     * rejection stamped with an earlier index names that
     * earlier frame and surfaces as ITS rejection (the
     * frame-scoped surfaced mark keeps it from swallowing
     * this frame's own ack), and only the rejection stamped
     * with this frame's index names this send. The old
     * wall-clock comparison charged an earlier frame's
     * rejection to this commit whenever both landed inside
     * one millisecond.
     */
    private takePendingAckRejection;
    /**
     * A server ack stanza (HB-1043): only an error ack of
     * class=message naming a committed outbound message is
     * this service's business — every other ack (another
     * class, an id we never committed) is left exactly as
     * silent as before. The rejection is parked BEFORE the
     * store lookup, so a commit racing this ack either finds
     * the parked rejection at its commit point or has already
     * landed the record this lookup finds; no interleaving
     * loses it. A store failure keeps the parked rejection
     * for the commit point instead of guessing. Addendum 5:
     * a clean ack retires the distribution tracking it names
     * (the frame's verdict is in), and parking is gated —
     * an in-flight commit parks before the lookup, a store
     * failure or a flushed frame with no findable record
     * parks at the lookup, and an ack naming an id this
     * service never flushed parks nowhere. Addendum 20:
     * the lookup parks only while a commit is in flight —
     * a settled commit has no commit point left, so its
     * flushed frame's rejection surfaces at the lookup
     * instead of orphaning in the park.
     */
    private handleServerAck;
    private recordDeadLetter;
    /**
     * Per-chat mutex with a bounded wait AND a bounded hold (Bagian 6).
     * The wait bound is enforced by racing the queue tail against a
     * timeout: a waiter that outlives it fails with
     * 'messages/lock-timeout' and the watchdog event fires. The hold
     * bound (HB-562) is a per-holder timer started at acquisition: when
     * it fires, the watchdog event fires again and the handle's
     * `expired` promise rejects, so the holder's operation fails with
     * the same structured 'messages/lock-timeout' and the caller's
     * finally releases the lock for the next waiter. The watchdog
     * never kills the transport and never guesses the stuck
     * operation's outcome.
     *
     * A waiter that wakes on a lock entry detached by dispose()
     * (HB-698 addendum 4) does not take that entry: it steps out
     * of the detached chain and queues again on the current
     * generation's entry, so it serialises behind whatever holds
     * the chat now instead of running beside a new send under a
     * second lock. This is the second line: dispose() settles a
     * parked waiter first (addendum 6), so the re-queue only runs
     * for a waiter whose turn came due exactly as dispose+restart
     * landed — one repeat per dispose — and a disposed (not
     * restarted) service still fails the waiter with
     * 'messages/disposed', exactly as before.
     */
    private acquireLock;
}
//# sourceMappingURL=messages.d.ts.map