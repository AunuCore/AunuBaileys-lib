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
}
interface Contextual {
    mentions?: string[];
    quoted?: QuotedRef;
}
export interface MediaInput extends Contextual {
    url: string;
    mimetype: string;
    fileSha256: Uint8Array;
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
export interface PollResultInput extends Contextual {
    name: string;
    votes: {
        optionName: string;
        count: number;
    }[];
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
export interface ForwardInput {
    content: ContentInput;
    score?: number;
}
export interface DeleteInput {
    key: MessageKeyInput;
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
export interface StickerAudioInput {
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
    pollResult: PollResultInput;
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
}
export declare const buildMessageProto: (content: ContentInput, options?: MessageBuildOptions, depth?: number) => Uint8Array;
/** Standalone encoder for the group sender-key distribution shape (message field 2). */
export declare const buildSenderKeyDistributionProto: (groupId: string, distribution: Uint8Array) => Uint8Array;
export interface ParsedMessage {
    content: ContentInput;
    messageSecret?: Uint8Array;
    viewOnce?: ViewOnceVersion;
    aiLabel?: boolean;
    forwarded?: boolean;
    forwardingScore?: number;
}
export declare const parseMessageProto: (bytes: Uint8Array, depth?: number) => ParsedMessage;
export {};
//# sourceMappingURL=message-proto.d.ts.map