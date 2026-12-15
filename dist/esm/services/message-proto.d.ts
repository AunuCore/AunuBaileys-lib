/**
 * The encoder's user-address binding, exported so the sticker
 * surfaces judge mentions by exactly the predicate the encoder
 * applies (HB-974 addendum 27) instead of a looser copy that
 * only lands its verdict after an upload.
 */
export declare const isDigitUserAddress: (value: string) => boolean;
export interface QuotedRef {
    id: string;
    chat: string;
    sender: string;
    /** The quoted message itself, encoded as a stub of its own shape. */
    stub?: ContentInput;
}
export interface MessageKeyInput {
    chat: string;
    id: string;
    fromMe?: boolean;
    participant?: string;
    /**
     * The 1:1 peer's username as the stanza carried it (HB-1013):
     * the sender's on an inbound stanza, the recipient peer's on
     * an own-device echo. A stanza-level fact, not a proto field,
     * so the proto parser never fills it — the receive pipeline
     * maps it from the stanza attributes onto the stored record.
     */
    remoteJidUsername?: string;
    /** A group/broadcast author's username from the stanza (HB-1013); stanza-level like remoteJidUsername. */
    participantUsername?: string;
}
/**
 * Channel-forward attribution carried on a content's context
 * (D-1501-A, recorded fact): the channel JID and name, the channel
 * message's server id and the forwarding score (both defaulting to 1
 * at the surface that normalises this shape), plus the optional
 * content-type and accessibility labels. The field NAMES and their
 * context placement are recorded; the context field number for the
 * sub-message is recorded nowhere, so the byte encoder refuses this
 * facet by name instead of inventing a number (see buildContextInfo).
 */
export interface ForwardedNewsletterInfo {
    newsletterJid: string;
    newsletterName: string;
    serverMessageId?: number;
    contentType?: string;
    accessibilityText?: string;
    forwardingScore?: number;
}
interface Contextual {
    mentions?: string[];
    quoted?: QuotedRef;
    /** The sender's group member label (HB-1052), carried on the wire as ContextInfo field 62. */
    memberLabel?: MemberLabelInput;
    forwardedNewsletter?: ForwardedNewsletterInfo;
    /**
     * Group status mark (D-2387-A, recorded fact): on the wire this
     * travels as the context flag `isGroupStatus` on the inner
     * message of a group send — a status/story posted directly
     * inside a group. The context field number for that flag is
     * recorded nowhere, so the byte encoder refuses the facet by
     * name instead of inventing a number (see buildContextInfo);
     * the object-level surface lives in content.ts.
     */
    groupStatus?: boolean;
}
export interface MediaInput extends Contextual {
    /**
     * Media spoiler mark (D-1506-A, recorded fact): on the wire this
     * travels as the context flag `isSpoiler` of the media message,
     * not as a wrapper message. The context field number for that
     * flag is recorded nowhere, so the byte encoder refuses the facet
     * by name instead of inventing a number (see buildContextInfo);
     * the object-level surface lives in content.ts / media-inspect.ts.
     */
    spoiler?: boolean;
    url: string;
    mimetype: string;
    /**
     * The plaintext digest. Optional at the type level because
     * the parser must not fabricate one for wire media whose
     * digest is absent or wrong-length (HB-982 addendum 107);
     * the encoder still requires a 32-byte digest, so such
     * parsed media surfaces incomplete instead of relaying.
     */
    fileSha256?: Uint8Array;
    fileEncSha256?: Uint8Array;
    mediaKey?: Uint8Array;
    fileLength?: number;
    directPath?: string;
    mediaKeyTimestamp?: number;
    jpegThumbnail?: Uint8Array;
    caption?: string;
}
export interface ExtendedTextInput extends Contextual {
    text: string;
    matchedText?: string;
    description?: string;
    title?: string;
    jpegThumbnail?: Uint8Array;
}
export interface ImageInput extends MediaInput {
    height?: number;
    width?: number;
    viewOnce?: boolean;
}
export interface VideoInput extends MediaInput {
    seconds?: number;
    gifPlayback?: boolean;
    height?: number;
    width?: number;
    viewOnce?: boolean;
    /** Video note variant: carried on the dedicated message field instead of the plain video field. */
    ptv?: boolean;
}
export interface AudioInput extends MediaInput {
    seconds?: number;
    ptt?: boolean;
    waveform?: Uint8Array;
}
export interface StickerInput extends MediaInput {
    height?: number;
    width?: number;
    isAnimated?: boolean;
    isAvatar?: boolean;
    /** Lottie sticker flag (D-1076-A): sticker message field 21, recorded in the reference protobuf schema. */
    isLottie?: boolean;
    emojis?: string;
}
export interface DocumentInput extends MediaInput {
    fileName: string;
    title?: string;
    pageCount?: number;
}
export interface EventInput extends Contextual {
    name: string;
    description?: string;
    startTime: number;
    endTime?: number;
    joinLink?: string;
    extraGuestsAllowed?: boolean;
    canceled?: boolean;
    location?: {
        latitude: number;
        longitude: number;
        name?: string;
    };
}
export interface PollCreationInput extends Contextual {
    name: string;
    options: string[];
    selectableCount?: number;
    encKey?: Uint8Array;
}
export interface PollVoteInput {
    pollKey: MessageKeyInput;
    encPayload: Uint8Array;
    encIv: Uint8Array;
    senderTimestampMs?: number;
}
/**
 * Secret-encrypted add-on (schema-recorded): Message field 82
 * carries the SecretEncryptedMessage sub-message — targetMessageKey
 * (field 1, a MessageKey), encPayload (2, bytes), encIv (3, bytes),
 * secretEncType (4, enum: EVENT_EDIT 1, MESSAGE_EDIT 2,
 * MESSAGE_SCHEDULE 3, POLL_EDIT 4, POLL_ADD_OPTION 5) and
 * remoteKeyId (5, string). Only the fields present on the wire are
 * carried: the parser fills exactly what the sub-message holds and
 * the encoder writes exactly what the input holds, so generate and
 * relay stay symmetric (invariant D). The MESSAGE_EDIT decryption
 * surface lives in message-edit.ts.
 */
export interface SecretEncryptedMessageInput {
    targetMessageKey: MessageKeyInput;
    encPayload?: Uint8Array;
    encIv?: Uint8Array;
    secretEncType?: number;
    remoteKeyId?: string;
}
export interface PollResultInput extends Contextual {
    name: string;
    votes: {
        optionName: string;
        count: number;
    }[];
}
/**
 * Scheduled call creation (schema-recorded): the sub-message rides
 * Message field 61 and carries the scheduled timestamp in ms
 * (field 1), the call type (field 2: voice 1, video 2) and an
 * optional title (field 3). The schema names no contextInfo field
 * for this shape, so it does not extend Contextual.
 */
export interface ScheduledCallCreationInput {
    scheduledTimestampMs: number;
    callType?: 'voice' | 'video';
    title?: string;
}
/**
 * Scheduled call edit (schema-recorded): Message field 65, carrying
 * the target message key (field 1) and the edit type (field 2:
 * cancel 1 — the only edit the schema names).
 */
export interface ScheduledCallEditInput {
    key: MessageKeyInput;
    editType?: 'cancel';
}
export interface AlbumInput extends Contextual {
    expectedImageCount?: number;
    expectedVideoCount?: number;
    items?: ContentInput[];
}
export interface ContactCard {
    displayName: string;
    vcard: string;
}
export interface ContactsInput extends Contextual {
    displayName?: string;
    list: ContactCard[];
}
export interface LocationInput extends Contextual {
    latitude: number;
    longitude: number;
    name?: string;
    address?: string;
    accuracyInMeters?: number;
    caption?: string;
    live?: boolean;
}
export interface ReactionInput {
    key: MessageKeyInput;
    text: string;
    senderTimestampMs?: number;
}
export interface ButtonReplyInput extends Contextual {
    selectedButtonId: string;
    displayText?: string;
}
export interface ListReplyInput extends Contextual {
    selectedRowId: string;
    title?: string;
    description?: string;
}
export interface GroupInviteInput extends Contextual {
    groupJid: string;
    inviteCode: string;
    groupName?: string;
    caption?: string;
    inviteExpiration?: number;
}
export interface PinInput {
    key: MessageKeyInput;
    type: 'pin' | 'unpin';
    senderTimestampMs?: number;
}
export interface ProductInput extends Contextual {
    productId: string;
    title: string;
    description?: string;
    currencyCode?: string;
    priceAmount1000?: number;
    retailerId?: string;
    url?: string;
    body?: string;
    footer?: string;
    businessOwnerJid?: string;
    image?: MediaInput;
}
export interface AiRichInput extends Contextual {
    text: string;
    /** Further text sub-messages, in order, after the primary text sub-message. The rich shape carries repeated sub-messages; the surface keeps the first one as `text` so single-text values stay unchanged. */
    additionalTexts?: string[];
}
export declare const BOT_CAPABILITY_TYPES: Readonly<Record<string, number>>;
export interface RichTagCardSubmessage {
    /** Recorded sub-message type (2 = text). Defaults to 2 when a text is carried. */
    messageType?: number;
    messageText?: string;
}
/**
 * Rich tag card (HB-604): a rich response tagged as coming from a
 * named AI model. The envelope is a bot-forwarded wrapper (message
 * field 104) around a rich response (field 97) whose context info
 * carries the forward stamp (score 1, forwarded, the bot JID, forward
 * origin META_AI), while the tag itself — model name override,
 * invoker, capabilities — rides in the message context info's bot
 * metadata (field 35 / 7) of the OUTER message. The kind is
 * address-agnostic by recorded evidence: it is NOT a PN-only kind.
 */
export interface RichTagCardInput {
    /** Convenience primary text; becomes the single text sub-message when `submessages` is absent. */
    text?: string;
    submessages?: RichTagCardSubmessage[];
    modelNameOverride?: string;
    invokerJid?: string;
    /** Capability names from BOT_CAPABILITY_TYPES or their recorded numbers; normalized to numbers at build and on parse. */
    caps?: (string | number)[];
    /** Bot JID stamped into the inner forward info; defaults to the recorded bot address. */
    botJid?: string;
}
export interface ForwardInput {
    content: ContentInput;
    score?: number;
}
export interface DeleteInput {
    key: MessageKeyInput;
}
/**
 * A history-sync notification carried by a protocol message of type 5
 * (parse-only). Field numbers follow the recorded notification layout:
 * fileSha256 = 1, fileLength = 2, mediaKey = 3, fileEncSha256 = 4,
 * directPath = 5, syncType = 6, chunkOrder = 7, originalMessageId = 8,
 * progress = 9, oldestMsgInChunkTimestampSec = 10,
 * initialHistBootstrapInlinePayload = 11, peerDataRequestSessionId = 12.
 * There is deliberately no encoder for this shape: the notification is
 * only ever received (the phone pushes history to the linked device),
 * so `buildMessageProto` refuses the kind with the structured
 * 'unknown-shape' error like every other encoder-less kind.
 */
export interface HistorySyncNotificationInput {
    fileSha256?: Uint8Array;
    fileLength?: number;
    mediaKey?: Uint8Array;
    fileEncSha256?: Uint8Array;
    directPath?: string;
    syncType?: number;
    chunkOrder?: number;
    originalMessageId?: string;
    progress?: number;
    oldestMsgInChunkTimestampSec?: number;
    initialHistBootstrapInlinePayload?: Uint8Array;
    peerDataRequestSessionId?: string;
}
/**
 * An app-state sync key share carried by a protocol message of
 * type 7 (parse-only, HB-1035 addendum 14). The phone pushes
 * the app-state mutation keys to the linked device through
 * this message; without it the companion holds no key material
 * and can never run the app-state sync the server expects.
 * Layout: the protocol message's field 7 carries
 * AppStateSyncKeyShare{keys = 1 (repeated)}; each
 * AppStateSyncKey carries keyId = 1 (a message wrapping the
 * key id bytes at its field 1) and keyData = 2 (a message
 * wrapping keyData bytes at field 1, fingerprint bytes at
 * field 2, timestamp at field 3). There is deliberately no
 * encoder: the share is only ever received, so
 * `buildMessageProto` refuses the kind like the history-sync
 * notification.
 */
export interface AppStateSyncKeyInput {
    keyId: Uint8Array;
    keyData: Uint8Array;
    fingerprint?: Uint8Array;
    timestamp?: number;
}
export interface AppStateSyncKeyShareInput {
    keys: AppStateSyncKeyInput[];
}
/**
 * HB-1035 addendum 26: an app-state sync key request carried
 * by a protocol message of type 7 — field 8 carries the
 * request, whose field 1 repeats one AppStateSyncKeyId
 * (field 1: the keyId bytes) per key the sender lacks. A
 * companion holding no app-state keys asks its primary for
 * the keys the server's syncd state names; the primary
 * answers with a key share.
 */
export interface AppStateSyncKeyRequestInput {
    keyIds: Uint8Array[];
}
export interface DisappearingSettingInput {
    expirationSeconds: number;
    settingTimestamp?: number;
}
export interface LimitSharingInput {
    sharingLimited: boolean;
    trigger?: number;
    initiatedByMe?: boolean;
}
/**
 * Group member label (HB-1052): a protocol message of type
 * GROUP_MEMBER_LABEL_CHANGE (30) whose field 27 carries the
 * label — label (1), labelTimestamp (2), showAdminBadge (3).
 * The same shape rides ContextInfo field 62 on ordinary group
 * messages, naming the sender's current label. An empty label
 * clears the member's label.
 */
export interface MemberLabelInput {
    label: string;
    labelTimestamp?: number;
    showAdminBadge?: boolean;
}
/**
 * One wallpaper arm of a direct-chat theme setting (D-1698-B /
 * D-1704-J). Field numbers follow the recorded theme proto layout:
 * default = field 10, solidColor = 11, stockImage = 12,
 * customImage = 13, animated = 14 of the theme setting message.
 */
export interface ChatThemeWallpaperInput {
    kind: 'default' | 'solidColor' | 'stockImage' | 'customImage' | 'animated';
    /** default / solidColor arms. */
    isDoodleEnabled?: boolean;
    /** solidColor arm: ARGB colours, carried as fixed32. */
    backgroundLightArgb?: number;
    backgroundDarkArgb?: number;
    doodleLightArgb?: number;
    doodleDarkArgb?: number;
    /** stockImage arm. */
    stockImageId?: string;
    /** animated arm. */
    animatedWallpaperId?: string;
    /** stockImage / animated / customImage arms: dim level, carried as float32. */
    dimLevel?: number;
    /** customImage arm: uploaded wallpaper media reference. */
    directPath?: string;
    mediaKey?: Uint8Array;
    fileEncSha256?: Uint8Array;
    fileSha256?: Uint8Array;
}
/**
 * Direct-chat theme setting (D-1698-B / D-1704-J): a protocol
 * message of type CHAT_THEME_SETTING (34) whose field 30 carries the
 * theme setting. The same builder serves generate and relay
 * (invariant D).
 */
export interface ChatThemeInput {
    settingTimestampMs?: number;
    clearTheme?: boolean;
    colorSchemeId?: string;
    wallpaper?: ChatThemeWallpaperInput;
}
export interface StickerAudioInput extends Contextual {
    sticker: StickerInput;
    audio: AudioInput;
    /** Hex SHA-256 of the audio, recorded by callers that pre-stamp the sticker payload; validated as 64 hex chars. */
    soundSha256?: string;
}
export interface StickerPackInput extends Contextual {
    stickerPackId: string;
    name: string;
    publisher: string;
    stickers: {
        fileName?: string;
        emojis?: string[];
        isAnimated?: boolean;
    }[];
    caption?: string;
    packDescription?: string;
    fileLength?: number;
    fileSha256?: Uint8Array;
}
export interface InteractiveButtonInput {
    name: string;
    paramsJson: string;
}
export interface InteractiveInput extends Contextual {
    headerTitle?: string;
    headerSubtitle?: string;
    bodyText?: string;
    footerText?: string;
    buttons?: InteractiveButtonInput[];
    messageParamsJson?: string;
    cards?: InteractiveInput[];
}
export interface ButtonsInput extends Contextual {
    contentText: string;
    footerText?: string;
    buttons: {
        buttonId: string;
        displayText: string;
    }[];
}
export interface ListInput extends Contextual {
    title: string;
    buttonText: string;
    description?: string;
    footerText?: string;
    sections: {
        title?: string;
        rows: {
            title: string;
            description?: string;
            rowId: string;
        }[];
    }[];
}
export interface A2uiInput extends Contextual {
    uuid?: string;
    /** The widget payload JSON, carried as the interactive widget block data. */
    data: string;
    type?: string;
    fallback?: string;
    text?: string;
}
/** The public content union: exactly one shape key per value. */
export type ContentInput = {
    text: string;
} | {
    extendedText: ExtendedTextInput;
} | {
    image: ImageInput;
} | {
    video: VideoInput;
} | {
    audio: AudioInput;
} | {
    sticker: StickerInput;
} | {
    document: DocumentInput;
} | {
    event: EventInput;
} | {
    pollCreation: PollCreationInput;
} | {
    pollVote: PollVoteInput;
} | {
    secretEncryptedMessage: SecretEncryptedMessageInput;
} | {
    pollResult: PollResultInput;
} | {
    scheduledCallCreation: ScheduledCallCreationInput;
} | {
    scheduledCallEdit: ScheduledCallEditInput;
} | {
    album: AlbumInput;
} | {
    contacts: ContactsInput;
} | {
    location: LocationInput;
} | {
    reaction: ReactionInput;
} | {
    buttonReply: ButtonReplyInput;
} | {
    listReply: ListReplyInput;
} | {
    groupInvite: GroupInviteInput;
} | {
    pin: PinInput;
} | {
    product: ProductInput;
} | {
    aiRichResponse: AiRichInput;
} | {
    richTagCard: RichTagCardInput;
} | {
    sharePhoneNumber: true;
} | {
    requestPhoneNumber: true;
} | {
    forward: ForwardInput;
} | {
    delete: DeleteInput;
} | {
    disappearingSetting: DisappearingSettingInput;
} | {
    limitSharing: LimitSharingInput;
} | {
    memberLabel: MemberLabelInput;
} | {
    chatTheme: ChatThemeInput;
} | {
    stickerAudio: StickerAudioInput;
} | {
    stickerPack: StickerPackInput;
} | {
    interactive: InteractiveInput;
} | {
    buttons: ButtonsInput;
} | {
    list: ListInput;
} | {
    a2ui: A2uiInput;
} | {
    senderKeyDistribution: SenderKeyDistributionInput;
} | {
    historySyncNotification: HistorySyncNotificationInput;
} | {
    appStateSyncKeyShare: AppStateSyncKeyShareInput;
} | {
    appStateSyncKeyRequest: AppStateSyncKeyRequestInput;
};
export interface SenderKeyDistributionInput {
    groupId: string;
    distribution: Uint8Array;
}
/** The single shape key of a content value; malformed unions are rejected structurally. */
export declare const contentKindOf: (content: ContentInput) => string;
export type ViewOnceVersion = 'v1' | 'v2' | 'v2ext';
export interface MessageBuildOptions {
    /** 32-byte message secret stamped into the message context info (schema field 3 of the context-info message). */
    messageSecret?: Uint8Array;
    viewOnce?: ViewOnceVersion;
    /** Marks the message with the AI/bot metadata label in the message context info. */
    aiLabel?: boolean;
    /** Wraps the message in the ephemeral (disappearing-message) wrapper, schema field 40 (HB-697). */
    ephemeral?: boolean;
    /**
     * Extra media hosts the caller explicitly allows beside the
     * recorded download allowlist (HB-878 addendum 10): an
     * upload descriptor the caller's own host policy accepted
     * must still encode, so the locator gate honours the same
     * explicit hosts. Hostnames only; at most 64.
     */
    allowedMediaHosts?: readonly string[];
}
/**
 * Envelope keys of a decoded message RECORD (the object shape a
 * generic proto decode produces), outermost first in traversal
 * order. The first eight mirror the byte-level wrappers this layer
 * already unwraps; the last four are recorded envelope shapes whose
 * byte field numbers are recorded nowhere in this tree's sources
 * (F1) — they are therefore unwrapped at the record level only,
 * exactly like the object-level spoiler facet (D-1506-A), and no
 * field number is invented for them.
 */
export declare const MESSAGE_ENVELOPE_KEYS: readonly string[];
export interface UnwrappedMessageRecord {
    /** The innermost record after every envelope layer is removed. */
    record: Record<string, unknown>;
    /** Envelope field names traversed, outermost first. */
    envelopes: string[];
}
/**
 * Unwrap the envelope chain of a decoded message record (F1): each
 * envelope carries its inner message either under its `message`
 * slot or as the envelope value itself — the same two shapes the
 * media classifier descends. The walk is depth-bounded and
 * cycle-guarded; a malformed envelope value stops the descent and
 * the record reached so far is returned, never a throw on wire
 * data. Before this helper existed, a record wrapped in
 * `lottieStickerMessage` / `audioStickerMessage` /
 * `groupMentionedMessage` / `spoilerMessage` classified as unknown
 * and was dropped by object-level consumers.
 */
export declare const unwrapMessageRecord: (input: unknown) => UnwrappedMessageRecord;
export declare const buildMessageProto: (content: ContentInput, options?: MessageBuildOptions, depth?: number) => Uint8Array;
/** Standalone encoder for the group sender-key distribution shape (message field 2). */
export declare const buildSenderKeyDistributionProto: (groupId: string, distribution: Uint8Array) => Uint8Array;
/**
 * Wrap built message bytes in the own-device copy envelope
 * (HB-1057): field 31 carrying the destination chat JID and
 * the wrapped message, so a companion device receiving the
 * copy files it under the destination chat as our own sent
 * message instead of as an inbound message from ourselves.
 */
export declare const wrapDeviceSentMessageBytes: (protoBytes: Uint8Array, destinationJid: string) => Uint8Array;
export interface ParsedMessage {
    content: ContentInput;
    /** The destination chat a deviceSentMessage copy names (HB-1057): the message was sent by one of our own devices to this chat. */
    deviceSentTo?: string;
    messageSecret?: Uint8Array;
    /**
     * The secure-meta service label, recovered by inference: the label
     * is not a proto field, so on the wire its only proto trace is the
     * messageSecret stamp it forces. The parser therefore sets this
     * exactly when a stamp is present AND the content kind does not
     * stamp a secret for its own reasons (see parseMessageProto). The
     * one ambiguity is inherent: a caller-stamped secret on a plain
     * kind is indistinguishable from the label's stamp and also reads
     * as labelled.
     */
    secureMetaServiceLabel?: boolean;
    viewOnce?: ViewOnceVersion;
    aiLabel?: boolean;
    forwarded?: boolean;
    forwardingScore?: number;
    /** The message arrived inside the ephemeral (disappearing-message) wrapper, schema field 40 (HB-697). */
    ephemeral?: boolean;
}
export declare const parseMessageProto: (bytes: Uint8Array, depth?: number) => ParsedMessage;
export {};
//# sourceMappingURL=message-proto.d.ts.map