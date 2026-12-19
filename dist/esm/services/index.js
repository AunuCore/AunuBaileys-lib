// Public surface of the L5 domain services: the host plus every service
// built on the SessionPort. All services are constructed explicitly by the
// caller and registered on a ServiceHost; nothing here is a module-level
// singleton. The one name collision across modules (ProductInput) is
// resolved by alias: the catalog input keeps the plain name, the product
// message shape is ProductMessageInput.
export { ServiceHost } from './host.js';
export { ClientEventBridge } from './event-bridge.js';
export { GROUP_SERVER_JID, SERVER_JID, assertIqOk, attrOf, childOf, childText, childrenNamed, childrenOf, requireIqResult, sanitizeInt, sanitizeLimit, stanzaErrorOf, textOf, unsupportedError, IqClient } from './iq.js';
export { GROUP_BOT_PRODUCTS, GroupsService, parseGroupNode } from './groups.js';
export { APP_STATE_COLLECTIONS, AppStatePatcher, BUSINESS_BROADCAST_LIST_API_VERSION, BUSINESS_BROADCAST_LIST_COLLECTION, BUSINESS_BROADCAST_LIST_SCHEMA, MAX_BROADCAST_LIST_PARTICIPANTS, SYNC_ACTION_FIELD, boolAction, broadcastListEventFromAction, broadcastListRemoveSpec, broadcastListSetSpec, decodeLabelScheduleAction, deriveAppStateKeyMaterial, encodeLabelScheduleAction, labelScheduleFromAction, MAX_LABEL_SCHEDULE_WINDOWS, validateBroadcastListId, validateBroadcastListRecord } from './appstate.js';
export { ChatsService, MAX_TC_TOKEN_BYTES, MAX_TC_TOKEN_INDEX_ENTRIES, MAX_TC_TOKEN_NODES_EXAMINED, TC_TOKEN_BUCKET_SECONDS, TC_TOKEN_INDEX_KEY, TC_TOKEN_NAMESPACE, TcTokenManager, isTcTokenRegularUser } from './chats.js';
export { ContactsService } from './contacts.js';
export { PresenceService } from './presence.js';
export { NEWSLETTER_POST_REVOKE_ATTR, NEWSLETTER_POST_EDIT_ATTR, decodeBinaryNewsletterMetadata, buildNewsletterPostRevokeNode, buildNewsletterPostEditNode, MAX_NEWSLETTER_BATCH, MAX_NEWSLETTER_PICTURE_BYTES, NEWSLETTER_BATCH_DEFAULT_DELAY_MS, NewsletterService, buildForwardChannelContent, extractNewsletterInviteCode, normalizeForwardedNewsletterInfo, parseNewsletterMetadata, parseNewsletterReactionSenders, parseNewsletterSubscribedList } from './newsletter.js';
export { MediaService, NEWSLETTER_MEDIA_PATH, isAllowedMediaHost, isValidMediaDirectPath, isValidMediaDownloadUrl } from './media.js';
export { PrivacyService } from './privacy.js';
export { NotificationsService } from './notifications.js';
export { BusinessService, MAX_PRODUCT_IMAGE_URLS } from './business.js';
export { AntiTeleGuard, CALL_LINK_AUDIO_PREFIX, CALL_LINK_VIDEO_PREFIX, CallsService, buildCallAckNode, buildCallLinkNode, buildCallLinkUrl, callStatusFromNode, parseCallEvents, parseCallLink } from './calls.js';
export { createGraphQlUnsupported, createInteropUnsupported, createManagedAccountUnsupported, createRegistrationUnsupported, createUnsupportedServices } from './unsupported.js';
export { CommunitiesService, parseCommunityNode } from './communities.js';
export { DEFAULT_SESSION_WATCHDOG_CHECK_INTERVAL_MS, DEFAULT_SESSION_WATCHDOG_QUIET_AFTER_MS, SessionWatchdogService } from './session-watchdog.js';
export { INTEROP_DEFAULT_SERVER, createInteropHelpers, isInteropJid, parseInteropJid } from './interop.js';
export { MexTransportService } from './mex-transport.js';
export { REACHOUT_ENFORCEMENT_TYPES, REACHOUT_TIMELOCK_FETCH_PATH, REACHOUT_TIMELOCK_NOTIFY_OPERATION, REACHOUT_TIMELOCK_NOTIFY_PATH, REACHOUT_TIMELOCK_QUERY_ID, ReachoutTimelockService, parseReachoutTimelockPayload } from './reachout.js';
export { GROUP_HISTORY_MAX_MESSAGES, GROUP_HISTORY_MAX_PINNED, GROUP_HISTORY_MAX_PLAIN_BYTES, GROUP_HISTORY_WINDOW_MS, authorizeGroupHistoryRetry, buildGroupHistoryBundle, buildPollAddOptionLists, compressGroupHistory, decompressGroupHistory, selectGroupHistoryMessages, selectOutOfWindowPinnedMessages } from './group-history.js';
export { MESSAGE_CAPPING_FETCH_PATH, MESSAGE_CAPPING_INPUT_TYPE, MESSAGE_CAPPING_QUERY_ID, MESSAGE_CAPPING_STATUSES, MessageCappingService, parseMessageCappingPayload } from './message-capping.js';
export { STICKER_PACK_MAX_COVER_BYTES, STICKER_PACK_MAX_STICKER_BYTES, STICKER_PACK_MAX_STICKERS, STICKER_PACK_MAX_THUMBNAIL_BYTES, buildStickerPack, buildStoredZip } from './sticker-pack.js';
export { EXCLUDED_CONFIG_OPTIONS, SERVICE_EVENT_NAMES } from './events-config.js';
export { BOT_CAPABILITY_TYPES, MAX_UNCOUNTED_ASSOCIATED_ENTRIES, MESSAGE_ASSOCIATION_TYPES, PAIRED_MEDIA_ASSOCIATION_TYPE, PAIRED_MEDIA_MOTION_PHOTO_CHILD, PAIRED_MEDIA_MOTION_PHOTO_PARENT, RICH_SUBMESSAGE_TYPE, buildLivePhotoPairing, buildMessageProto, buildSenderKeyDistributionProto, buildUnCountedAssociatedMessageBytesList, buildUnCountedAssociatedMessageList, contentKindOf, parseMessageAssociationRecord, parseMessageProto, parseUnCountedAssociatedMessageBytesList, parseUnCountedAssociatedMessageList, richCodeSubmessage, richInlineImageSubmessage, richLatexSubmessage, richTableSubmessage, uncountedEntryFromContent, validateMessageAssociation } from './message-proto.js';
export { BIZ_REQUIRED_KINDS, assertAddressable, buildGroupStatusMetaNode, buildMemberLabelMetaNode, buildOutgoing, buildStatusMentionedUsersNode, buildStatusMentionMetaNode, contentStampsMessageSecret, effectiveContentKindOf, groupStatusOf, mediaSpoilerOf, relayOutgoing, withGroupStatus, withMediaSpoiler } from './content.js';
export { SOUND_STICKER_MAX_AUDIO_BYTES, SOUND_STICKER_MAX_STICKER_BYTES, buildSoundSticker, computeSoundSha256, sendSoundSticker, stampSoundSha256IntoWebP } from './sound-sticker.js';
export { buildExifChunkData, buildStickerExifPayload, isWebPBuffer, readSoundSha256FromWebP, readStickerExifFromWebP, readWebpChunks, readWebpExifData, webpCanvasSize, webpIsAnimated, writeStickerExifToWebP, writeWebpExif } from './sticker-exif.js';
export { STICKER_MAX_BYTES, buildSticker, inspectStickerWebp, sendSticker } from './sticker.js';
export { MemoryMessageStore, MessagesService, buildBizCompanionNode, generateMessageId, peerIdFromJid, sessionPeerIdFromJid } from './messages.js';
export { PollManager, sha256HexOf } from './poll.js';
export { computeAudioDurationSeconds, computeMediaMetadata, computeVideoMetadata, getMediaType, inspectMediaDownload } from './media-inspect.js';
export { decryptMessageEdit, deriveMessageEditKey, isEncryptedMessageEdit } from './message-edit.js';
export { BOT_MESSAGE_INFO, decryptMsmsgBotMessage, decodeDecryptedMsmsgMessage, deriveBotMessageKey, encryptMsmsgBotMessage, extractBotMessageText, parseMsmsgBotMessage, parseUnifiedResponseData, textFromUnifiedResponse } from './meta-ai.js';
export { PAYMENT_FIELD_OFFSET, REMINDER_FREQUENCIES, REMINDER_STATUSES, SPLIT_PAYMENT_STATUSES, MAX_EQUAL_SPLIT_PARTICIPANTS, buildEqualSplitPayment, buildPaymentReminder, buildSplitPayment, buildSplitPaymentUpdate, isReminderFrequency, isReminderStatus, isSplitPaymentStatus, money, readMoney, readPaymentContent } from './payment.js';
export { MAX_RICH_PRIMITIVES, RICH_EDIT_PROTOCOL_TYPE, buildRichEdit, buildRichMessage, compileRichMessage, parseRichEdit } from './rich-message.js';
// Phase 2 feature-delta modules (fix-all session, post-3.0.1 batch).
export { REVEAL_KEY_LENGTH, SCHEDULED_CHAT_MAX_DELAY_SECONDS, SCHEDULED_MAX_MEDIA_ATTACHMENTS, SCHEDULED_MIN_DELAY_SECONDS, SCHEDULED_NACK_CODE, SCHEDULED_NEWSLETTER_MAX_DELAY_SECONDS, SCHEDULED_PER_CHAT_CAP, SCHEDULED_SECRET_ENC_TYPE, SERVER_SCHEDULED_CONTENT_KINDS, ScheduledMessageRegistry, buildConditionalRevealMessage, buildScheduledMsgMetaNode, buildServerScheduledMessage, buildUnscheduleProtocolMessage, countScheduledMedia, decodeScheduledMessage, decryptWithRevealKey, encodeScheduledMessage, encryptWithRevealKey, generateRevealKey, isScheduledNack419, openScheduledMessage, parseServerScheduledMessage, scheduledErrorFromNack, scheduledTargetKindOf, sealScheduledMessage, validateScheduleWindow } from './scheduled.js';
export { NEWSLETTER_STATUS_ATTRIBUTION_TYPE, applyChannelStatusAttribution, buildChannelStatusAckNode, buildChannelStatusAttribution, buildChannelStatusListNode, buildChannelStatusPublishNode, buildNewsletterStatusNode, buildNewsletterStatusReactionNode, buildNewsletterStatusRevokeNode, ChannelStatusReceiver, ChannelStatusService, makeChannelStatus, makeNewsletterStatusSender, parseChannelStatusList, parseChannelStatusNode, parseNewsletterStatusAck } from './newsletter-status.js';
export { oggOpusDurationSamples, parseOggOpusPackets, repacketizeOggOpusToCode3 } from './ogg-opus.js';
export { PDO_MAX_AGE_SECONDS, buildPdoResendKeys, buildPdoUnrecoverableEvent, classifyPdoResponse, correlatePdoResponse, isPdoMessageWithinAge, isPdoResponseFromPrimary } from './pdo-resend.js';
export { MAX_MODERN_LIST_ENTRIES, MODERN_CONSTRUCTOR_DEFERRED_REASON, buildCommentMessage, buildEventInviteMessage, buildPollAddOptionMessage, buildQuestionMessage, buildScheduledCallMessage, buildStatusAddYoursMessage, buildStatusAudienceMetadata, buildStatusMentionMessage, buildStatusMetadata, buildStatusQuestionAnswerMessage, isDeferredModernConstructor, listDeferredModernConstructors } from './modern-constructors.js';
export { HISTORY_SYNC_ON_DEMAND_FIELDS, HISTORY_SYNC_ON_DEMAND_MAX_MSG_COUNT, HISTORY_SYNC_ON_DEMAND_MEMBER_NAME, HISTORY_SYNC_ON_DEMAND_REGISTRY, HISTORY_SYNC_ON_DEMAND_REQUEST_FIELD_NAME, HISTORY_SYNC_ON_DEMAND_TYPE_NAME, HISTORY_SYNC_RECORDED_FIELDS, HISTORY_SYNC_RECORDED_MESSAGE_TYPES, assertHistorySyncWireShapeKnown, buildHistorySyncOnDemandRequest, encodeHistorySyncOnDemandRequest } from './history-sync.js';
export { HISTORY_SYNC_TYPES, decodeHistorySync, historyKeyToMessageKey } from './history-proto.js';
export { HISTORY_SYNC_PAUSED_TIMEOUT_MS, HistorySyncService, MAX_HISTORY_SYNC_INFLATED_BYTES, PROCESSABLE_HISTORY_TYPES, processHistoryDocument } from './history-pipeline.js';
export { AIRichBuilder, BUILDER_SEND_TIMEOUT_MS, ButtonBuilder, ButtonV2Builder, CarouselBuilder, MAX_BUILDER_BUTTONS, MAX_CAROUSEL_CARDS, MB, MESSAGE_BUILDER_VERSION, Toolkit } from './message-builder.js';
export { BanChecker, MAX_BAN_CHECK_DIGITS, MIN_BAN_CHECK_DIGITS, checkBan, normalizeBanCheckNumber } from './ban-check.js';
export { MAX_RICH_MENU_BUTTONS, MAX_RICH_MENU_CARDS, RichMenuBuilder, buildRichMenu, sendRichMenu } from './rich-menu.js';
export { MAX_NATIVE_FLOW_PARAMS_BYTES, NATIVE_FLOW_BASE_BUTTON_NAMES, NATIVE_FLOW_BUTTON_LIMITS, NATIVE_FLOW_BUTTON_NAMES, NATIVE_FLOW_BUTTON_TO_FLOW, NATIVE_FLOW_D1710B_BUTTON_NAMES, NATIVE_FLOW_D1767D_ADD1_BUTTON_NAMES, NATIVE_FLOW_D1767D_BUTTON_NAMES, WEB_SUPPORTED_INTERACTIVE_FLOWS, buildBottomSheetFlow, buildBottomSheetParams, buildReviewAndPayMessage, checkNativeFlowButtons, prepareNativeFlowMessageForRelay, sendReviewAndPay, validateBottomSheetParams, validateReviewAndPayParams } from './native-flow.js';
export { buildSocialPreview } from './link-preview.js';
export { MAX_MUSIC_ALLOWED_HOSTS, MUSIC_ALLOWLIST_DEFERRED_REASON, STICKER_CONSTRUCTOR_DEFERRED_REASON, buildChannelSticker, buildLinkSticker, buildLocationSticker, buildMessageSticker, buildMusicAllowlist, buildMusicMessage, buildMusicSticker, isDeferredStickerConstructor, isMusicHostAllowed, listDeferredStickerConstructors, parseMusicUrlHost } from './status-stickers.js';
export { MAX_VOICE_WAKE_PHRASE_LENGTH, MAX_VOICE_WAKE_SCOPES, VOICE_RECOGNITION_DEFERRED_REASON, VoiceWakePhraseStore, bindVoiceRecognition, matchVoiceWakePhrase, normalizeWakeText } from './voice-wake.js';
export { HTML_APP_BUDGET_BYTES, HTML_APP_CEILING_BYTES, HTML_APP_GUARD_DEFERRED_REASON, MAX_MULTIPLAYER_SEAT, MULTIPLAYER_RECONNECT_INITIAL_MS, MULTIPLAYER_RECONNECT_MAX_MS, MULTIPLAYER_TRANSPORT_DEFERRED_REASON, buildMultiplayerPrelude, multiplayerReconnectDelayMs, validateHtmlApp } from './html-app.js';
export { AudioNormalizer, BroadcastListRelay, BroadcastRelay, DEFAULT_TARGET_LUFS, DEFAULT_TRUE_PEAK_DBTP, KeepInChat, LOCATION_CARD_DEFERRED, MAX_BROADCAST_JIDS, MAX_BROADCAST_LIST_DEVICES, broadcastJidList, broadcastListSend, buildFooterAudio, buildLocationButtonCard, buildProductHeader, buildStickerReaction, buildViewOnceText, keepInChat, normalizeAudioWith, sendLocationButtonCard, sendStickerReaction, sendViewOnceText, unkeepInChat, validateAudioNormalizeParams, validateBroadcastJidList, validateBroadcastListDevices, validateKeepMessageKey } from './relay-extras.js';
export { DEFAULT_MISSED_CALL_TIMEOUT_MS, MAX_CALL_FRAME_BYTES, MAX_CALL_HISTORY_ENTRIES, MAX_ENDED_CALL_HISTORY, MAX_FRAMES_PER_PUMP, MAX_TRACKED_CALLS, MediaFeeder, VOIP_AUDIO_CODEC, VOIP_CODECS, VOIP_DEFERRED_WIRE_SURFACES, VOIP_VIDEO_CODEC, VoipSignalingService, buildVoipAcceptNode, buildVoipOfferNode, buildVoipTerminateNode, createCallManager, parseCallTransitions, registerCallServices } from './voip.js';
export { MAX_VOICE_AUDIO_BYTES, MAX_VOICE_SAMPLE_RATE, MIN_VOICE_SAMPLE_RATE, VoiceRecognitionService } from './voice-recognition.js';
export { MAX_USERNAME_QUERY_USERS, USERNAME_MAX_LENGTH, USERNAME_MEX_DATA_PATH_PREFIX, USERNAME_MEX_QUERY_IDS, USERNAME_MIN_LENGTH, UsernameService, buildUsernameQueryNode, isUsernameFormatValid, parseUsernameList, usernameMexPayloadOf, validateUsernameFormat, validateUsernamePin } from './username.js';
export { RECONNECT_ANTI_BAN_COOLDOWN_MS, RECONNECT_ANTI_BAN_THRESHOLD, RECONNECT_ANTI_BAN_WINDOW_MS, RECONNECT_BASE_DELAY_MS, RECONNECT_MAX_DELAY_MS, createReconnectManager } from './reconnect-manager.js';
export { ANTI_DELETE_DEFAULT_MAX_MESSAGES, ANTI_DELETE_DEFAULT_TTL_MS, AntiDeleteWatcher, onMessageDeleted, resendTargetForDeleted } from './anti-delete.js';
export { MAX_PHOTO_REACTIONS, PHOTO_REACTION_CACHE_TTL_MS, PhotoReactions, REACTION_TAP_MAX_AGE_MS, ReactionTapWatcher, isAnimatedWebp, isWebp } from './photo-reactions.js';
export { POLL_POLTYPE_CREATION, QUIZ_POLTYPE, QuizPollTracker, buildQuizPoll, buildQuizPollSendPlan } from './quiz-poll.js';
export { NewsletterVotePoll } from './newsletter-vote-poll.js';
export { UNALLOCATED_NEWSLETTER_SURFACES, assertNewsletterSurfaceAllocated, newsletterSurfaceStatus } from './newsletter-surfaces.js';
export { MAX_STATUS_ENTRIES, MAX_STATUS_FETCH_RESULT_BYTES, STATUS_BROADCAST_JID, extractStatusEntry, makeStatusStore } from './status-store.js';
export { buildStatusReactionPlan, buildStatusViewReceiptNode, makeUserStatusInteractor } from './status-interactions.js';
export { buildExternalAdReplyContext } from './external-ad-reply.js';
export { USYNC_FEATURES, buildBusinessQueryElement, buildBusinessUserElement, buildFeatureQueryElement, buildSidelistDeleteUserElement, buildSidelistQueryElement, parseBusinessUser, parseFeatureUser, parseSidelistUser } from './usync-protocols.js';
export { SendQueue, createSendQueue } from './send-queue.js';
export { compareVersions, createVersionStore, newerVersion } from './version-store.js';
export { ViewOnceDownloader, downloadViewOnce, RecentMessageStore, extractViewOnceFromRawMessage, hasUsableMediaCredentials, isSufficientStoredMessage } from './view-once-download.js';
//# sourceMappingURL=index.js.map