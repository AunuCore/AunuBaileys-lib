import type { BuilderSender } from './message-builder.js';
import { type ContentInput, type MessageKeyInput, type ViewOnceVersion } from './message-proto.js';
export interface RelayPortOptions {
    timeoutMs?: number;
}
/** Sender port for surfaces whose payload is finished proto bytes rather than a content value. */
export type RelayProtoSender = (chatJid: string, protoBytes: Uint8Array) => Promise<unknown>;
/** Local v3 bound on one broadcast relay fan-out (see the fragment entry). */
export declare const MAX_BROADCAST_JIDS = 256;
/**
 * Options a relay sender port accepts on one send: the message
 * secret the single shared build stamped, forwarded so the sender
 * rebuilds the IDENTICAL proto instead of stamping a fresh random
 * secret per send (HB-616). This extends the builder sender
 * contract inside this module's own types: `MessagesService.send`
 * already accepts a caller secret through its send options, so the
 * messages service satisfies this port as-is; a host wrapper typed
 * strictly as BuilderSender must forward the third argument for the
 * parity to hold through it.
 */
export interface RelaySendOptions {
    messageSecret?: Uint8Array;
    /**
     * Parity options (HB-740 / HB-743 / HB-745): the relay's own
     * validation build is made with the legacy shape kept and
     * mentions unreconciled, so a sender that rebuilds for delivery
     * (the messages service) must be told to build the same way —
     * otherwise the bytes that leave are a converted/reconciled
     * rebuild and the returned protoBytes are not what was sent.
     */
    legacyInteractive?: boolean;
    mentionFormat?: 'pn' | 'lid' | 'keep';
}
export interface BroadcastRelaySender {
    send: (chatJid: string, content: ContentInput, opts?: RelaySendOptions) => Promise<unknown>;
}
/**
 * Caller options for one broadcast relay (HB-753): the catalog rule
 * is that a relay preserves the legacy buttons/list shape unless
 * asked otherwise, so `legacyInteractive` defaults to true (the
 * HB-740 parity behaviour). Passing false asks for the send path's
 * legacy-to-native conversion instead — the relay's single shared
 * build is then made WITH the conversion and every per-JID send is
 * told to convert the same way, so the returned protoBytes are the
 * converted bytes actually sent, never the legacy build nobody
 * received (or vice versa).
 */
export interface BroadcastRelayOptions {
    legacyInteractive?: boolean;
    /**
     * Bound on one per-recipient send, in milliseconds
     * (HB-676 addendum 99): a recipient whose send has not
     * settled within the bound records a
     * 'service/broadcast-send-timeout' failure and the
     * fan-out moves on, instead of one hung recipient
     * blocking every recipient behind it forever. Must be
     * a positive safe integer when supplied. Without this
     * option the sender port contract is must-settle.
     */
    sendTimeoutMs?: number;
}
export interface BroadcastRelayFailure {
    jid: string;
    code: string;
    message: string;
    /**
     * True when the failure is a send timeout (HB-676
     * addendum 117): the bound cannot cancel the sender
     * call, so the message may yet be delivered to this
     * recipient — retrying the entry blindly can
     * duplicate it. Absent for certain failures.
     */
    mayStillDeliver?: boolean;
}
export interface BroadcastRelayResult {
    /** The deduplicated broadcast JIDs the relay was attempted against, in caller order. */
    jids: string[];
    /** The single shared build of the content (generate/relay parity: built once, relayed as-is). */
    protoBytes: Uint8Array;
    requiresBiz: boolean;
    messageSecret?: Uint8Array;
    delivered: string[];
    failures: BroadcastRelayFailure[];
}
/**
 * Validates a caller-supplied broadcast JID list: an array of
 * 1..MAX_BROADCAST_JIDS entries, every entry a broadcast list
 * address — classified `broadcast` with a digit user part, so
 * ghost addresses and the named status surface are refused
 * (HB-858 addendum 12). Duplicates collapse on the canonical
 * spelling keeping first-seen order (the local v3 decision
 * recorded in the fragment), and the canonical spellings are
 * what the relay sends to. Anything else is rejected
 * structurally before any send happens.
 */
export declare const validateBroadcastJidList: (input: unknown) => string[];
/** Broadcast-list relay over an injected sender port. One instance, no module-level state. */
export declare class BroadcastRelay {
    private readonly sender?;
    constructor(sender?: BroadcastRelaySender | undefined);
    relay(jidListInput: unknown, content: ContentInput, optionsInput?: BroadcastRelayOptions): Promise<BroadcastRelayResult>;
}
/** Convenience: relay one content value to a broadcast JID list through a sender port. */
export declare const broadcastJidList: (sender: BroadcastRelaySender, jidList: unknown, content: ContentInput, options?: BroadcastRelayOptions) => Promise<BroadcastRelayResult>;
/**
 * HB-1062: a business broadcast list is addressed as one
 * `<id>@broadcast` chat and fanned out sender-key style,
 * like a group — one stanza to the list address, the
 * sender key distributed to the member devices behind the
 * port. The per-JID BroadcastRelay above cannot express
 * that shape (it sends individually per recipient), so the
 * list surface rides its own port: `sendSenderKey` puts
 * the one sender-key stanza on the wire for the list,
 * `distributeSenderKey` (when the port offers it) carries
 * the key distribution to the member devices first, and
 * `retryToDevice` is the recorded retry form — the stanza
 * re-sent with `to` naming the list and `participant`
 * naming the one device, without a participants node.
 */
export interface BroadcastListSender {
    sendSenderKey: (listJid: string, protoBytes: Uint8Array, opts?: RelaySendOptions) => Promise<unknown>;
    distributeSenderKey?: (listJid: string, deviceJids: string[]) => Promise<unknown>;
    retryToDevice: (listJid: string, participantDeviceJid: string, protoBytes: Uint8Array) => Promise<unknown>;
}
/** Local v3 bound on the member devices one list distribution names. */
export declare const MAX_BROADCAST_LIST_DEVICES = 1024;
export interface BroadcastListRelayResult {
    /** Canonical list address the stanza was sent to. */
    listJid: string;
    /** The single shared build of the content (generate/relay parity: built once, sent as-is). */
    protoBytes: Uint8Array;
    requiresBiz: boolean;
    messageSecret?: Uint8Array;
    /** Member devices the sender-key distribution was attempted for, in caller order. */
    distributedTo: string[];
    failures: BroadcastRelayFailure[];
}
/**
 * Validate the member-device list of one broadcast-list
 * distribution (HB-1062): 1..MAX_BROADCAST_LIST_DEVICES
 * user addresses (a device suffix is kept — distribution
 * is per device), deduplicated on the full device form.
 */
export declare const validateBroadcastListDevices: (input: unknown) => string[];
export declare class BroadcastListRelay {
    private readonly sender?;
    constructor(sender?: BroadcastListSender | undefined);
    /**
     * Send one content value to a broadcast list sender-key
     * style (HB-1062): the content is built once through the
     * shared outgoing builder, the sender key is distributed
     * to the member devices when the port offers
     * distribution, and one sender-key stanza goes to the
     * list address. A distribution failure is recorded and
     * the send still proceeds — the retry form below is how
     * an undistributed device recovers.
     */
    relay(listJidInput: unknown, deviceJidsInput: unknown, content: ContentInput, optionsInput?: BroadcastRelayOptions): Promise<BroadcastListRelayResult>;
    /**
     * The recorded retry form (HB-1062): re-send the stanza
     * bytes with `to` naming the list and `participant`
     * naming the one device that missed it, without a
     * participants node. The port owns the stanza shape;
     * this surface owns the address verdicts.
     */
    retry(listJidInput: unknown, participantDeviceInput: unknown, protoBytesInput: unknown, optionsInput?: RelayPortOptions): Promise<{
        listJid: string;
        participant: string;
    }>;
}
/** Convenience: relay one content value to a broadcast list through a sender-key port. */
export declare const broadcastListSend: (sender: BroadcastListSender, listJid: unknown, deviceJids: unknown, content: ContentInput, options?: BroadcastRelayOptions) => Promise<BroadcastListRelayResult>;
export interface AudioNormalizeParams {
    /** Integrated loudness target in LUFS. Local v3 contract: default -16, range -60..0. */
    targetLufs?: number;
    /** True-peak ceiling in dBTP. Local v3 contract: default -1, range -20..0. */
    truePeakDbtp?: number;
    /** Optional loudness-range cap in LU. Local v3 contract: range 1..50 when present. */
    loudnessRangeLu?: number;
}
export interface ResolvedAudioNormalizeParams {
    targetLufs: number;
    truePeakDbtp: number;
    loudnessRangeLu?: number;
}
export declare const DEFAULT_TARGET_LUFS = -16;
export declare const DEFAULT_TRUE_PEAK_DBTP = -1;
/** Validates and resolves loudness parameters at the boundary; every number is sanitised here. */
export declare const validateAudioNormalizeParams: (input?: AudioNormalizeParams) => ResolvedAudioNormalizeParams;
/**
 * Processor port: given raw audio bytes and the validated parameters,
 * return normalised audio bytes. The processing engine behind this
 * port is NOT recorded in this tree; implementations belong to the
 * host.
 */
export type AudioNormalizeProcessor = (input: {
    audio: Uint8Array;
    params: ResolvedAudioNormalizeParams;
}) => Promise<Uint8Array>;
export interface AudioNormalizeResult {
    audio: Uint8Array;
    params: ResolvedAudioNormalizeParams;
}
/** Loudness normaliser with an injectable processor port. One instance, no module-level state. */
export declare class AudioNormalizer {
    private readonly processor?;
    private readonly timeoutMs;
    constructor(processor?: AudioNormalizeProcessor | undefined, options?: RelayPortOptions);
    normalizeAudio(audioInput: unknown, paramsInput?: AudioNormalizeParams): Promise<AudioNormalizeResult>;
}
/** Convenience matching the recorded surface name: normalise audio through an injected processor. */
export declare const normalizeAudioWith: (processor: AudioNormalizeProcessor, audio: unknown, params?: AudioNormalizeParams, options?: RelayPortOptions) => Promise<AudioNormalizeResult>;
export declare const validateKeepMessageKey: (input: unknown) => MessageKeyInput;
/**
 * Keep-in-chat port (local v3 contract): apply or remove the kept
 * state for one message key. The wire shape that carries this on the
 * server side is NOT recorded in this tree — see the fragment entry —
 * so the port is where a host with recorded facts plugs in.
 */
export interface KeepInChatPort {
    setKept: (input: {
        key: MessageKeyInput;
        keep: boolean;
    }) => Promise<void>;
}
/** Keep / unkeep surface over an injected port. One instance, no module-level state. */
export declare class KeepInChat {
    private readonly port?;
    private readonly timeoutMs;
    constructor(port?: KeepInChatPort | undefined, options?: RelayPortOptions);
    keepMessage(keyInput: unknown): Promise<{
        key: MessageKeyInput;
        keep: true;
    }>;
    unkeepMessage(keyInput: unknown): Promise<{
        key: MessageKeyInput;
        keep: false;
    }>;
    private apply;
}
/** Convenience matching the recorded surface names. */
export declare const keepInChat: (port: KeepInChatPort, key: unknown, options?: RelayPortOptions) => Promise<{
    key: MessageKeyInput;
    keep: true;
}>;
export declare const unkeepInChat: (port: KeepInChatPort, key: unknown, options?: RelayPortOptions) => Promise<{
    key: MessageKeyInput;
    keep: false;
}>;
export interface LocationButtonCardSpec {
    latitude: number;
    longitude: number;
    name?: string;
    address?: string;
    /** Card body override; defaults to the address, then the name. */
    bodyText?: string;
    footerText?: string;
    /** Reply-button id carried in the cta params; defaults to 'open-location'. */
    buttonId?: string;
}
export interface BuiltLocationButtonCard {
    location: ContentInput;
    card: ContentInput;
    locationBytes: Uint8Array;
    cardBytes: Uint8Array;
    /**
     * The message secret stamped into the card build, present on the
     * result of sendLocationButtonCard (whose cardBytes are the bytes
     * actually sent). The pure builder below stamps no secret — its
     * cardBytes are the secretless golden shape — so this stays
     * absent there.
     */
    messageSecret?: Uint8Array;
    /** Recorded-but-unshaped facets that this surface does NOT send (see the fragment entry). */
    deferred: string[];
}
export declare const LOCATION_CARD_DEFERRED: readonly string[];
/**
 * Builds a location button card as the two catalog-verified messages
 * that carry it: a location message, then an interactive card with one
 * cta reply button. A single-message location header is not a recorded
 * shape, so it is reported in `deferred`, never invented.
 */
export declare const buildLocationButtonCard: (specInput: LocationButtonCardSpec) => BuiltLocationButtonCard;
/**
 * Sends the location message first, then its button card, through a
 * sender port. The returned bytes are the bytes actually sent
 * (HB-616 addendum 1): both messages are rebuilt here through the
 * shared outgoing builder — the same path the sender's own build
 * takes — and the card's stamped secret is passed on the card send,
 * so the returned cardBytes byte-equal the sent card proto instead
 * of naming a secretless build nobody received. The location is not
 * a biz-required kind, so its bytes are unchanged by the rebuild.
 */
export declare const sendLocationButtonCard: (sender: BroadcastRelaySender, jidInput: unknown, spec: LocationButtonCardSpec, options?: RelayPortOptions) => Promise<BuiltLocationButtonCard>;
export interface BuiltViewOnceText {
    content: ContentInput;
    viewOnce: ViewOnceVersion;
    protoBytes: Uint8Array;
}
/** Builds a view-once text: plain conversation text under the catalogued view-once modifier (default v2). */
export declare const buildViewOnceText: (textInput: unknown, versionInput?: unknown) => BuiltViewOnceText;
/** Delivers a view-once text's finished proto bytes through a proto sender port. */
export declare const sendViewOnceText: (sender: RelayProtoSender, jidInput: unknown, text: unknown, version?: unknown, options?: RelayPortOptions) => Promise<BuiltViewOnceText>;
export interface BuiltStickerReaction {
    content: ContentInput;
    protoBytes: Uint8Array;
}
/**
 * Builds a sticker reaction: the catalogued reaction shape aimed at a
 * sticker message's key. No distinct sticker-reaction wire shape is
 * recorded, so nothing is added over the reaction shape.
 */
export declare const buildStickerReaction: (keyInput: unknown, textInput: unknown, senderTimestampMsInput?: unknown) => BuiltStickerReaction;
/** Sends a sticker reaction through a sender port. */
export declare const sendStickerReaction: (sender: BuilderSender, jidInput: unknown, key: unknown, text: unknown, senderTimestampMs?: unknown, options?: RelayPortOptions) => Promise<BuiltStickerReaction>;
/**
 * footerAudio is DEFERRED: only its name and the recorder's own note
 * that clients do not render it are recorded; no footer-audio field
 * exists on any catalogued shape. This refuses structurally instead of
 * inventing a field or silently dropping the facet.
 */
export declare const buildFooterAudio: (input: unknown) => never;
/**
 * product-header is DEFERRED: only its name and the recorder's note
 * that it needs a real business catalog are recorded; the catalogued
 * product shape is a whole product message, not a header on another
 * message, and no product-header field is recorded anywhere.
 */
export declare const buildProductHeader: (input: unknown) => never;
//# sourceMappingURL=relay-extras.d.ts.map