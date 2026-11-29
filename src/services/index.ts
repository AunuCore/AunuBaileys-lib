// Public surface of the L5 domain services: the host plus every service
// built on the SessionPort. All services are constructed explicitly by the
// caller and registered on a ServiceHost; nothing here is a module-level
// singleton. The one name collision across modules (ProductInput) is
// resolved by alias: the catalog input keeps the plain name, the product
// message shape is ProductMessageInput.

export { ServiceHost, type DomainService, type ServiceFault } from './host.js'
export { ClientEventBridge } from './event-bridge.js'
export {
	GROUP_SERVER_JID,
	SERVER_JID,
	assertIqOk,
	attrOf,
	childOf,
	childText,
	childrenNamed,
	childrenOf,
	requireIqResult,
	sanitizeInt,
	sanitizeLimit,
	stanzaErrorOf,
	textOf,
	unsupportedError,
	IqClient,
	type IqRequest,
	type StanzaErrorInfo
} from './iq.js'
export {
	GroupsService,
	parseGroupNode,
	type GroupMetadata,
	type GroupParticipant,
	type ParticipantAction,
	type ParticipantOutcome
} from './groups.js'
export {
	AppStatePatcher,
	SYNC_ACTION_FIELD,
	boolAction,
	type AppStateCollectionState,
	type AppStateKeyMaterial,
	type AppStateKeysProvider,
	type AppStatePatchSpec,
	type PatchOperation
} from './appstate.js'
export { ChatsService, type ChatModification } from './chats.js'
export { ContactsService, type ContactStatus, type OnWhatsAppResult } from './contacts.js'
export { PresenceService, type PresenceType } from './presence.js'
export {
	NewsletterService,
	parseNewsletterMetadata,
	type NewsletterMessageRef,
	type NewsletterMetadata
} from './newsletter.js'
export {
	MediaService,
	type DownloadRequest,
	type MediaConnInfo,
	type MediaFetch,
	type MediaFetchResponse,
	type MediaServiceOptions,
	type MediaType,
	type UploadResult
} from './media.js'
export { PrivacyService, type PrivacyCategory } from './privacy.js'
export { NotificationsService, type NotificationsOptions } from './notifications.js'
export {
	BusinessService,
	type CatalogCollection,
	type CatalogProduct,
	type OrderDetails,
	type ProductInput
} from './business.js'
export {
	AntiTeleGuard,
	CallsService,
	type AntiTeleGuardOptions,
	type CallEventMap,
	type CallRejectedEvent
} from './calls.js'
export {
	createCommunityUnsupported,
	createGraphQlUnsupported,
	createInteropUnsupported,
	createManagedAccountUnsupported,
	createRegistrationUnsupported,
	createUnsupportedServices,
	type UnsupportedServices
} from './unsupported.js'
export {
	INTEROP_DEFAULT_SERVER,
	createInteropHelpers,
	isInteropJid,
	parseInteropJid,
	type InteropHelpers,
	type ParsedInteropJid
} from './interop.js'
export { MexTransportService } from './mex-transport.js'
export {
	EXCLUDED_CONFIG_OPTIONS,
	SERVICE_EVENT_NAMES,
	type ClientConfigOptions,
	type ServiceEventMap,
	type ServiceEventName
} from './events-config.js'
export {
	buildMessageProto,
	buildSenderKeyDistributionProto,
	contentKindOf,
	parseMessageProto,
	type A2uiInput,
	type AiRichInput,
	type AlbumInput,
	type AudioInput,
	type ButtonsInput,
	type ContactCard,
	type ContactsInput,
	type ContentInput,
	type DeleteInput,
	type DisappearingSettingInput,
	type DocumentInput,
	type EventInput,
	type ExtendedTextInput,
	type ForwardInput,
	type GroupInviteInput,
	type ImageInput,
	type InteractiveButtonInput,
	type InteractiveInput,
	type LimitSharingInput,
	type ListInput,
	type ListReplyInput,
	type LocationInput,
	type MediaInput,
	type MessageBuildOptions,
	type MessageKeyInput,
	type ParsedMessage,
	type PinInput,
	type PollCreationInput,
	type PollResultInput,
	type PollVoteInput,
	type ProductInput as ProductMessageInput,
	type QuotedRef,
	type ReactionInput,
	type SenderKeyDistributionInput,
	type StickerAudioInput,
	type StickerInput,
	type StickerPackInput,
	type VideoInput,
	type ViewOnceVersion,
	type ButtonReplyInput
} from './message-proto.js'
export {
	BIZ_REQUIRED_KINDS,
	assertAddressable,
	buildOutgoing,
	relayOutgoing,
	type AddressAssertOptions,
	type BuildOutgoingOptions,
	type BuildOutgoingResult
} from './content.js'
export {
	MemoryMessageStore,
	MessagesService,
	generateMessageId,
	peerIdFromJid,
	type DeadLetterEntry,
	type MessageStore,
	type MessagesEventMap,
	type MessagesServiceOptions,
	type SendOptions,
	type StoredMessage
} from './messages.js'
export { PollManager, sha256HexOf, type PollResults, type StoredPoll } from './poll.js'
export {
	inspectMediaDownload,
	type InspectedLocation,
	type InspectedMedia,
	type MediaDownloadInspection,
	type MediaDownloadUnavailableReason
} from './media-inspect.js'
export {
	decryptMessageEdit,
	deriveMessageEditKey,
	isEncryptedMessageEdit,
	type DecryptMessageEditInput,
	type DecryptedMessageEdit
} from './message-edit.js'
export {
	BOT_MESSAGE_INFO,
	decryptMsmsgBotMessage,
	decodeDecryptedMsmsgMessage,
	deriveBotMessageKey,
	encryptMsmsgBotMessage,
	extractBotMessageText,
	parseMsmsgBotMessage,
	parseUnifiedResponseData,
	textFromUnifiedResponse,
	type MsmsgBotMessageResult,
	type MsmsgDecryptInput,
	type MsmsgDecryptResult,
	type MsmsgEncryptInput,
	type UnifiedResponse,
	type UnifiedResponsePart
} from './meta-ai.js'
export {
	PAYMENT_FIELD_OFFSET,
	REMINDER_FREQUENCIES,
	REMINDER_STATUSES,
	SPLIT_PAYMENT_STATUSES,
	buildPaymentReminder,
	buildSplitPayment,
	buildSplitPaymentUpdate,
	isReminderFrequency,
	isReminderStatus,
	isSplitPaymentStatus,
	money,
	readMoney,
	readPaymentContent,
	type MoneyValue,
	type PaymentBuildResult,
	type PaymentPayload,
	type PaymentReminderInput,
	type PaymentReminderPayload,
	type ReminderFrequency,
	type ReminderStatus,
	type SplitPaymentInput,
	type SplitPaymentParticipant,
	type SplitPaymentPayload,
	type SplitPaymentStatus,
	type SplitPaymentUpdateInput,
	type SplitPaymentUpdatePayload
} from './payment.js'
export {
	MAX_RICH_PRIMITIVES,
	RICH_EDIT_PROTOCOL_TYPE,
	buildRichEdit,
	buildRichMessage,
	compileRichMessage,
	parseRichEdit,
	type BuiltRichEdit,
	type BuiltRichMessage,
	type CompiledRichMessage,
	type ParsedRichEdit,
	type RichCitation,
	type RichCodePrimitive,
	type RichDeferred,
	type RichFooterActionPrimitive,
	type RichFooterPrimitive,
	type RichHscrollItem,
	type RichHscrollPrimitive,
	type RichHtmlPrimitive,
	type RichImagePrimitive,
	type RichImageV2Primitive,
	type RichInlineEntity,
	type RichPrimitive,
	type RichSource,
	type RichSourcesPrimitive,
	type RichSuggestionsPrimitive,
	type RichTablePrimitive,
	type RichTextPrimitive,
	type RichTipPrimitive
} from './rich-message.js'
