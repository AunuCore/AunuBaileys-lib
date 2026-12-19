export declare const isDigitUserAddress: (value: string) => boolean;
/** Total encoded-size ceiling of one built message proto (HB-982 addendum 142): collections are capped per dimension, but 256 capped cards of uncapped text still materialised multi-MiB protos. Two MiB sits past every recorded shape's legitimate size and well inside the writer's per-field ceiling. */
export declare const MAX_MESSAGE_PROTO_BYTES = 2097152;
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
/**
 * One status attribution entry (D-1704-C addendum 2): the
 * recorded attribution type of a status post, carried on the
 * wire as a StatusAttribution sub-message (type field 1)
 * inside ContextInfo field 65. The recorded type domain is
 * the schema enum (0..8) plus the newsletter-status type 9
 * the channel-status publish carries.
 */
export interface StatusAttributionInput {
    type: number;
}
/**
 * The recorded feature-eligibility facet (D-1704-C addendum
 * 2): whether the status may be reshared, carried on the
 * wire as the FeatureEligibilities sub-message (canBeReshared
 * field 4) inside ContextInfo field 49.
 */
export interface FeatureEligibilitiesInput {
    canBeReshared?: boolean;
}
/**
 * The channel-status attribution a content value carries
 * (D-1704-C addendum 2): the statusAttributions entries plus
 * the feature eligibilities, merged onto the content by the
 * channel-status publish surface and encoded here into the
 * content's ContextInfo (fields 65 and 49).
 */
export interface ChannelStatusAttributionInput {
    statusAttributions?: StatusAttributionInput[];
    featureEligibilities?: FeatureEligibilitiesInput;
}
interface Contextual {
    mentions?: string[];
    quoted?: QuotedRef;
    /** The sender's group member label (HB-1052), carried on the wire as ContextInfo field 62. */
    memberLabel?: MemberLabelInput;
    /** The channel-status attribution (D-1704-C addendum 2), carried on the wire as ContextInfo fields 65 and 49. */
    channelStatusAttribution?: ChannelStatusAttributionInput;
    forwardedNewsletter?: ForwardedNewsletterInfo;
    /**
     * Paired-media marking (HB-1049 addendum 3): ContextInfo
     * field 59. The recorded motion-photo pair marks the
     * cover image MOTION_PHOTO_PARENT (5) and the motion
     * video MOTION_PHOTO_CHILD (6); only the recorded pair
     * values encode.
     */
    pairedMediaType?: number;
    /**
     * Group status mark (D-2387-A, HB-795 addenda 87/89): a
     * status/story posted directly inside a group. On the wire
     * a post content travels inside the group-status wrapper
     * (Message field 103) with this flag stamped on the inner
     * message's context (ContextInfo field 66) and an
     * `is_group_status` stanza meta; add-on/protocol shapes
     * travel unwrapped under the meta alone (see
     * GROUP_STATUS_ADDON_KINDS). The object-level surface
     * lives in content.ts.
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
    /** Motion-photo presentation offset in milliseconds (VideoMessage field 29, HB-1049 addendum 3): where the motion segment starts inside the paired video. */
    motionPhotoPresentationOffsetMs?: number;
    /**
     * The media bytes themselves, when the caller holds them
     * (HB-1073): a local computation source only, never a
     * wire field. Without an explicit seconds the encoder
     * stamps the duration computed from these bytes (MP4
     * mvhd), bounded by the computation's 64 MiB cap and
     * its stampable domain; an explicit seconds always wins,
     * and bytes that compute nothing stamp no seconds.
     */
    mediaBytes?: Uint8Array;
    gifPlayback?: boolean;
    height?: number;
    width?: number;
    viewOnce?: boolean;
    /** Video note variant: carried on the dedicated message field instead of the plain video field. */
    ptv?: boolean;
}
export interface AudioInput extends MediaInput {
    seconds?: number;
    /**
     * The media bytes themselves, when the caller holds them
     * (HB-1073): a local computation source only, never a
     * wire field. Without an explicit seconds the encoder
     * stamps the duration computed from these bytes (MP3 /
     * AMR / MP4 / Ogg-Opus), bounded by the computation's
     * 64 MiB cap and its stampable domain; an explicit
     * seconds always wins, and bytes that compute nothing
     * stamp no seconds.
     */
    mediaBytes?: Uint8Array;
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
    /** Group status mark (HB-795 addendum 89): an add-on shape, so it travels unwrapped under the stanza meta. */
    groupStatus?: boolean;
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
    /** Group status mark (HB-795 addendum 89): an add-on shape, so it travels unwrapped under the stanza meta. */
    groupStatus?: boolean;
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
    /** Group status mark (HB-795 addendum 87): this shape names no context field, so the wrapper and the stanza meta carry the mark. */
    groupStatus?: boolean;
}
/**
 * Scheduled call edit (schema-recorded): Message field 65, carrying
 * the target message key (field 1) and the edit type (field 2:
 * cancel 1 — the only edit the schema names).
 */
export interface ScheduledCallEditInput {
    key: MessageKeyInput;
    editType?: 'cancel';
    /** Group status mark (HB-795 addendum 87): this shape names no context field, so the wrapper and the stanza meta carry the mark. */
    groupStatus?: boolean;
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
    /** Group status mark (HB-795 addendum 89): an add-on shape, so it travels unwrapped under the stanza meta. */
    groupStatus?: boolean;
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
    /** Group status mark (HB-795 addendum 89): an add-on shape, so it travels unwrapped under the stanza meta. */
    groupStatus?: boolean;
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
export interface AiRichUnifiedResponse {
    /** GenAI unified-response payload as a JSON string (field 1). */
    data?: string;
    /** The same payload gzip-compressed (field 2). */
    gzipData?: Uint8Array;
}
/**
 * One rich sub-message (HB-1066): messageType 1,
 * messageText 3, and the recorded per-kind metadata
 * payloads — gridImage 2, image 4, code 5, table 6,
 * dynamic 7, latex 8, map 9, contentItems 10. The
 * metadata payloads ride as their recorded sub-message
 * bytes: this layer allocates the fields and preserves
 * them byte-exact across generate↔relay without
 * inventing inner shapes the catalog has not recorded.
 */
export interface AiRichSubmessage {
    messageType?: number;
    messageText?: string;
    gridImage?: Uint8Array;
    image?: Uint8Array;
    code?: Uint8Array;
    table?: Uint8Array;
    dynamic?: Uint8Array;
    latex?: Uint8Array;
    map?: Uint8Array;
    contentItems?: Uint8Array;
}
export interface AiRichInput extends Contextual {
    text: string;
    /** Further text sub-messages, in order, after the primary text sub-message. The rich shape carries repeated sub-messages; the surface keeps the first one as `text` so single-text values stay unchanged. */
    additionalTexts?: string[];
    /**
     * The full sub-message list (HB-1066), metadata
     * included. When present it is authoritative:
     * `additionalTexts` must be absent, and `text`
     * mirrors the first text sub-message ('' when the
     * response carries metadata only). Parse always
     * surfaces it beside the derived text fields.
     */
    submessages?: AiRichSubmessage[];
    /** The unified-response payload (field 3, HB-1066). */
    unifiedResponse?: AiRichUnifiedResponse;
}
export declare const BOT_CAPABILITY_TYPES: Readonly<Record<string, number>>;
export interface RichTagCardSubmessage {
    /** Recorded sub-message type (2 = text). Defaults to 2 when a text is carried. */
    messageType?: number;
    messageText?: string;
    /** Recorded per-kind metadata payloads (HB-1066), carried as their sub-message bytes. */
    gridImage?: Uint8Array;
    image?: Uint8Array;
    code?: Uint8Array;
    table?: Uint8Array;
    dynamic?: Uint8Array;
    latex?: Uint8Array;
    map?: Uint8Array;
    contentItems?: Uint8Array;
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
    /** Bot metadata disclaimer text (field 11, HB-1067); the recorded envelope stamps it even when empty. */
    messageDisclaimerText?: string;
    /** Bot metadata response id (field 26, HB-1067). */
    botResponseId?: string;
    /** Bot metadata prompt-template key (field 47 → BotPromptTemplateMetadata.promptKey 1, HB-1065/HB-1068). */
    promptKey?: string;
    /** The unified-response payload on the inner rich message (field 3, HB-1066). */
    unifiedResponse?: AiRichUnifiedResponse;
}
export interface ForwardInput {
    content: ContentInput;
    score?: number;
    /** Group status mark (HB-795 addendum 89): judged on the forwarded shape — an add-on inside stays unwrapped. */
    groupStatus?: boolean;
}
export interface DeleteInput {
    key: MessageKeyInput;
    /** Group status mark (HB-795 addendum 89): a protocol shape, so it travels unwrapped under the stanza meta. */
    groupStatus?: boolean;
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
    /** Group status mark (HB-795 addendum 89): a protocol shape, so it travels unwrapped under the stanza meta. */
    groupStatus?: boolean;
}
export interface LimitSharingInput {
    sharingLimited: boolean;
    trigger?: number;
    initiatedByMe?: boolean;
    /** Group status mark (HB-795 addendum 89): a protocol shape, so it travels unwrapped under the stanza meta. */
    groupStatus?: boolean;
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
/**
 * Status-mention notice (HB-1082): a protocol message of
 * type STATUS_MENTION_MESSAGE (25) naming the status
 * message key it mentions the recipient in. The donor
 * envelope names (statusMentionMessage /
 * groupStatusMentionMessage) are recorded in
 * spec/content-catalog.md; their Message field numbers
 * are recorded nowhere in this tree's sources, so the
 * notice encodes as the bare protocol message — the
 * recorded shape every other protocol arm here takes —
 * and `group` selects the stanza meta the send path
 * attaches (is_group_status_mention vs is_status_mention).
 */
export interface StatusMentionInput {
    /** Key of the status message that mentions the recipient. */
    key: MessageKeyInput;
    /** True when the notice targets a group (group status mention meta). */
    group?: boolean;
}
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
    /** Recorded StickerPackMessage upload facets (HB-1088 allocation, donor proto fields 7-9, 13-22). */
    fileEncSha256?: Uint8Array;
    mediaKey?: Uint8Array;
    directPath?: string;
    mediaKeyTimestamp?: number;
    trayIconFileName?: string;
    thumbnailDirectPath?: string;
    thumbnailSha256?: Uint8Array;
    thumbnailEncSha256?: Uint8Array;
    thumbnailHeight?: number;
    thumbnailWidth?: number;
    imageDataHash?: string;
    stickerPackSize?: number;
    /** Recorded StickerPackOrigin enum value (USER_CREATED = 1 in the donor build). */
    stickerPackOrigin?: number;
}
/** Message field 128 (HB-1088 allocation): a split-payment update naming the split and one participant. */
export interface SplitPaymentUpdateMessageInput {
    splitId: string;
    participantJid?: string;
}
/** EmbeddedMusic sub-message of the music content (Message field 129). */
export interface EmbeddedMusicInput {
    musicContentMediaId?: string;
    songId?: string;
    author?: string;
    title?: string;
    artworkDirectPath?: string;
    artworkSha256?: Uint8Array;
    artworkEncSha256?: Uint8Array;
    artistAttribution?: string;
    countryBlocklist?: Uint8Array;
    isExplicit?: boolean;
    artworkMediaKey?: Uint8Array;
    musicSongStartTimeInMs?: number;
    derivedContentStartTimeInMs?: number;
}
export interface MusicLyricWordOffsetInput {
    startIndex?: number;
    endIndex?: number;
    startOffsetMs?: number;
    endOffsetMs?: number;
}
export interface MusicLyricLineInput {
    startTimeInMs?: number;
    endTimeInMs?: number;
    text?: string;
    wordOffsets?: MusicLyricWordOffsetInput[];
}
/** Message field 129 (HB-1088 allocation): a music share with optional embedded track data and lyrics. */
export interface MusicInput extends Contextual {
    embeddedMusic?: EmbeddedMusicInput;
    songUri?: string;
    artworkUri?: string;
    /** Recorded MusicMessage style enum value (raw non-negative integer). */
    style?: number;
    lyrics?: {
        lines: MusicLyricLineInput[];
    };
}
/** Message field 130 (HB-1088 allocation): status link-preview style metadata (AUTO 0, COMPACT 1, FULL 2, IMMERSIVE 3). */
export interface StatusLinkPreviewInput {
    style: number;
}
/** Message field 131 (HB-1088 allocation): bot-platform registration success, a future-proof wrapper around one message. */
export interface BotPlatformRegistrationSuccessInput {
    message: ContentInput;
}
/** Message field 104: a bot-forwarded wrapper around one message. */
export interface BotForwardedInput {
    message: ContentInput;
}
/** Message field 113: an invite to follow a channel. */
export interface NewsletterFollowerInviteInput extends Contextual {
    newsletterJid: string;
    newsletterName?: string;
    jpegThumbnail?: Uint8Array;
    caption?: string;
}
/** Message field 78: an invite to administer a channel. */
export interface NewsletterAdminInviteInput extends Contextual {
    newsletterJid: string;
    newsletterName?: string;
    jpegThumbnail?: Uint8Array;
    caption?: string;
    inviteExpiration?: number;
}
/** Message field 98: a status interaction notification (type: UNKNOWN 0, STATUS_ADD_YOURS 1, STATUS_RESHARE 2, STATUS_QUESTION_ANSWER_RESHARE 3, STATUS_GROUP_STATUS_REPLY 4). */
export interface StatusNotificationInput {
    responseMessageKey?: MessageKeyInput;
    originalMessageKey?: MessageKeyInput;
    type?: number;
}
/** Message field 109: a quoted status reference (type: QUESTION_ANSWER 1). */
export interface StatusQuotedInput {
    type?: number;
    text?: string;
    thumbnail?: Uint8Array;
    originalStatusId?: MessageKeyInput;
}
/** Message field 110: a sticker interaction on a status (type: UNKNOWN 0, REACTION 1). */
export interface StatusStickerInteractionInput {
    key?: MessageKeyInput;
    stickerKey?: string;
    type?: number;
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
    statusMention: StatusMentionInput;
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
} | {
    splitPaymentUpdate: SplitPaymentUpdateMessageInput;
} | {
    music: MusicInput;
} | {
    statusLinkPreview: StatusLinkPreviewInput;
} | {
    botPlatformRegistrationSuccess: BotPlatformRegistrationSuccessInput;
} | {
    botForwarded: BotForwardedInput;
} | {
    newsletterFollowerInvite: NewsletterFollowerInviteInput;
} | {
    newsletterAdminInvite: NewsletterAdminInviteInput;
} | {
    statusNotification: StatusNotificationInput;
} | {
    statusQuoted: StatusQuotedInput;
} | {
    statusStickerInteraction: StatusStickerInteractionInput;
};
export interface SenderKeyDistributionInput {
    groupId: string;
    distribution: Uint8Array;
    /** Group status mark (HB-795 addendum 89): an add-on shape, so it travels unwrapped under the stanza meta. */
    groupStatus?: boolean;
}
/** The single shape key of a content value; malformed unions are rejected structurally. */
export declare const contentKindOf: (content: ContentInput) => string;
/**
 * Group status wire facts (HB-795 addenda 87/89, spec
 * content-catalog.md D-2387-A): ContextInfo field 66 carries
 * the `isGroupStatus` flag on the inner message, Message
 * field 103 carries the group-status wrapper (the
 * future-proof shape: field 1 holds the wrapped message),
 * and the stanza carries an `is_group_status` meta. The
 * message context info (Message field 35) stays OUTSIDE the
 * wrapper. Add-on/protocol shapes are never wrapped — the
 * recorded unwrapped set below travels plain under the
 * meta alone, judged on the effective shape through any
 * forward layers. The recorded set names wire shapes this
 * layer carries as: reaction, pollVote (poll update),
 * secretEncryptedMessage (the encrypted add-on carrier),
 * pin, senderKeyDistribution, and every protocol-message
 * shape (delete, disappearingSetting, limitSharing,
 * memberLabel, statusMention, chatTheme,
 * appStateSyncKeyRequest, sharePhoneNumber). Recorded
 * add-on names with no content kind in this layer
 * (comment/keep-in-chat shapes) have nothing to wrap here.
 */
export declare const GROUP_STATUS_WRAPPER_FIELD = 103;
export declare const GROUP_STATUS_CONTEXT_FIELD = 66;
/** True when the effective shape is a group-status add-on shape that travels unwrapped (HB-795 addendum 89). */
export declare const isGroupStatusAddonKind: (kind: string) => boolean;
/**
 * Recorded rich sub-message type values (HB-1075): the
 * catalog records TEXT 2 and CODE 5 (its golden vector);
 * the table/latex/image sub-message type values are not
 * recorded, so their builders below take the type from
 * the caller instead of inventing one. The donor's typed
 * inner shapes (tokenized code, table rows, latex source,
 * reelItem, carousel) stay deferred until byte-verified
 * vectors exist — HB-1075's own adoption condition — and
 * what is allocated here is the recorded-bytes sub-message
 * surface for code/table/latex/inlineImage with parity
 * vectors in the catalog.
 */
export declare const RICH_SUBMESSAGE_TYPE: Readonly<{
    readonly TEXT: 2;
    readonly CODE: 5;
}>;
/** Build a code sub-message from its recorded bytes (HB-1075; type 5 is the catalog-recorded value). */
export declare const richCodeSubmessage: (recordedBytes: Uint8Array) => AiRichSubmessage;
/** Build a table sub-message from its recorded bytes (HB-1075); the type value is caller-recorded. */
export declare const richTableSubmessage: (recordedBytes: Uint8Array, messageType: number) => AiRichSubmessage;
/** Build a latex sub-message from its recorded bytes (HB-1075); the type value is caller-recorded. */
export declare const richLatexSubmessage: (recordedBytes: Uint8Array, messageType: number) => AiRichSubmessage;
/** Build an inline-image sub-message from its recorded bytes (HB-1075; rides the recorded image field 4). */
export declare const richInlineImageSubmessage: (recordedBytes: Uint8Array, messageType: number) => AiRichSubmessage;
export declare const MESSAGE_ASSOCIATION_TYPES: Readonly<Record<string, number>>;
/** The paired-media association type the HB-1049 parent facet records (unnamed in the ledger). */
export declare const PAIRED_MEDIA_ASSOCIATION_TYPE = 24;
export interface MessageAssociationInput {
    /** Association type: a recorded name or a raw enum value. */
    type: string | number;
    /** Key of the parent message this message associates to. */
    parent: MessageKeyInput;
    /** Index of this message within the associated set (MessageAssociation field 3, HB-1049 addendum 3). */
    messageIndex?: number;
}
/** The recorded messageContextInfo.messageAssociation record shape. */
export interface MessageAssociationRecord {
    associationType: number;
    parentMessageKey: MessageKeyInput;
    /** Index within the associated set, when stated (field 3). */
    messageIndex?: number;
}
/** Recorded PairedMediaType values (ContextInfo field 59, HB-1049 addendum 3). */
export declare const PAIRED_MEDIA_MOTION_PHOTO_PARENT = 5;
export declare const PAIRED_MEDIA_MOTION_PHOTO_CHILD = 6;
/**
 * Validate one generic message association (HB-1049
 * addendum 1): the type resolves through the recorded
 * table, the parent key takes the full message-key
 * verdict, and an association naming an album parent is
 * refused — the recorded surface rejects the
 * albumParentKey conflict instead of letting two parent
 * mechanisms claim one child.
 */
export declare const validateMessageAssociation: (input: unknown, content?: ContentInput) => MessageAssociationRecord;
/**
 * Parse a decoded record's messageContextInfo.messageAssociation
 * (HB-1049 addendum 1). Record-level, like the envelope
 * facets whose byte field numbers this tree does not
 * record: a malformed association reads as absent, never
 * a throw on wire data.
 */
export declare const parseMessageAssociationRecord: (record: unknown) => MessageAssociationRecord | undefined;
/** One live-photo (motion photo) pairing (HB-1049 addendum 1). */
export interface LivePhotoPairing {
    /** The association the video child carries: MOTION_PHOTO against the cover parent. */
    association: MessageAssociationRecord;
    /** Presentation offset of the motion segment in milliseconds, when the caller records one. */
    motionPhotoPresentationOffsetMs?: number;
}
/**
 * Build the live-photo pairing for a cover parent
 * (HB-1049 addendum 1): the native form sends the cover
 * image as parent and the video as a MOTION_PHOTO child
 * associated to it. The motion_jpeg container form (XMP
 * APP1 segment plus appended MP4) records segment names
 * only in the ledger — its packet bytes are not recorded,
 * so this layer allocates the pairing surface and the
 * catalog states the container bound.
 */
export declare const buildLivePhotoPairing: (parent: MessageKeyInput, motionPhotoPresentationOffsetMs?: number) => LivePhotoPairing;
/**
 * One entry of an UnCountedAssociatedMessageList
 * (HB-1049 addendum 2): a WebMessageInfo (key 1, message
 * 2, messageTimestamp 3, status 4, participant 5,
 * pushName 19, messageSecret 49 — the layout the history
 * layer records). The message rides as its recorded
 * proto bytes so generate and relay stay byte-identical;
 * `uncountedEntryFromContent` builds them through the one
 * shared encoder.
 */
export interface UnCountedAssociatedEntry {
    key: MessageKeyInput;
    messageBytes?: Uint8Array;
    messageTimestamp?: number;
    status?: number;
    participant?: string;
    pushName?: string;
    messageSecret?: Uint8Array;
}
export interface UnCountedAssociatedMessageList {
    entries: UnCountedAssociatedEntry[];
    parentMessage?: MessageKeyInput;
    associationType?: number;
}
/** Local v3 bounds for one uncounted associated list (invariant A: the wire carries no count, the surface still caps). */
export declare const MAX_UNCOUNTED_ASSOCIATED_ENTRIES = 512;
/** Build one uncounted entry from a content value through the shared encoder (generate↔relay parity). */
export declare const uncountedEntryFromContent: (key: MessageKeyInput, content: ContentInput) => UnCountedAssociatedEntry;
/**
 * Encode an UnCountedAssociatedMessageList (HB-1049
 * addendum 2 recorded layout: repeated messages 1,
 * parentMessage 2, associationType 3).
 */
export declare const buildUnCountedAssociatedMessageList: (input: UnCountedAssociatedMessageList) => Uint8Array;
/** Parse an UnCountedAssociatedMessageList; an entry without a sound key is dropped, never a throw on wire data. */
export declare const parseUnCountedAssociatedMessageList: (bytes: Uint8Array) => UnCountedAssociatedMessageList | undefined;
export interface UnCountedAssociatedMessageBytesList {
    /** The recorded message bytes, one per associated message. */
    messageBytesList: Uint8Array[];
    parentMessage?: MessageKeyInput;
    associationType?: number;
}
/**
 * Encode the WithMessageBytes variant (HB-1049 addendum
 * 2): the ledger records the variant as the bytes-list
 * sibling of the container above; its parent/type
 * numbering follows the sibling's recorded layout, which
 * the catalog states as this variant's bound.
 */
export declare const buildUnCountedAssociatedMessageBytesList: (input: UnCountedAssociatedMessageBytesList) => Uint8Array;
/** Parse the WithMessageBytes variant; malformed entries drop, never a throw on wire data. */
export declare const parseUnCountedAssociatedMessageBytesList: (bytes: Uint8Array) => UnCountedAssociatedMessageBytesList | undefined;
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
    /**
     * Generic message association (HB-1049 addenda 1/3):
     * encoded at MessageContextInfo field 10 as
     * MessageAssociation {associationType (1),
     * parentMessageKey (2), messageIndex (3)} — the field
     * numbers recorded in spec/content-catalog.md.
     */
    association?: MessageAssociationInput;
    /**
     * Group status mark (HB-795 addenda 87/89): the message
     * is a status post inside a group — post shapes travel
     * in the field-103 wrapper with ContextInfo field 66 on
     * the inner message, add-on shapes travel unwrapped.
     * Equivalent to the content-level `groupStatus` mark;
     * the relay path threads the parsed mark through here.
     */
    groupStatus?: boolean;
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
    /** The message is a group status post (HB-795 addenda 87/89): recovered from the field-103 wrapper or the ContextInfo field-66 flag; the stanza-meta-only add-on form is the receive layer's verdict. */
    groupStatus?: boolean;
    /** The message association the messageContextInfo carried (field 10, HB-1049 addendum 3), when well-formed. */
    association?: MessageAssociationRecord;
}
export declare const parseMessageProto: (bytes: Uint8Array, depth?: number) => ParsedMessage;
export {};
//# sourceMappingURL=message-proto.d.ts.map