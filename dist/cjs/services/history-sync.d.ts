/** Message type names recorded for the history-sync delta. */
export declare const HISTORY_SYNC_RECORDED_MESSAGE_TYPES: readonly ["RecoverableHistoryConversation"];
export type HistorySyncRecordedMessageType = (typeof HISTORY_SYNC_RECORDED_MESSAGE_TYPES)[number];
/** Field names recorded for the history-sync delta, in the order recorded. */
export declare const HISTORY_SYNC_RECORDED_FIELDS: readonly ["historyChatId", "groupHistoryToggleMode", "omittedConversationsProvided", "supportOmittedConversationIndex", "knownEpoch", "mutationNames", "refreshSupported", "isCtwaMessageReceived", "webviewInteraction", "transcript"];
export type HistorySyncRecordedField = (typeof HISTORY_SYNC_RECORDED_FIELDS)[number];
/**
 * Guard for callers that reach for a history-sync wire shape: the
 * shape is deferred, and this fails loudly with a structured error
 * instead of letting a caller encode guessed field numbers. It takes
 * the recorded name being attempted so the error can name it.
 */
export declare const assertHistorySyncWireShapeKnown: (recordedName: string) => never;
/** Parent type name recorded for the on-demand history-sync request. */
export declare const HISTORY_SYNC_ON_DEMAND_TYPE_NAME: "PeerDataOperationRequestType";
/** Member name recorded under the parent type; its numeric value is not recorded. */
export declare const HISTORY_SYNC_ON_DEMAND_MEMBER_NAME: "HISTORY_SYNC_ON_DEMAND";
/** Request field name recorded for the on-demand history-sync request. */
export declare const HISTORY_SYNC_ON_DEMAND_REQUEST_FIELD_NAME: "historySyncOnDemandRequest";
/** Field names recorded for the on-demand request, in the order recorded. */
export declare const HISTORY_SYNC_ON_DEMAND_FIELDS: readonly ["chatJid", "onDemandMsgCount", "accountLid", "oldestMsgId", "oldestMsgTimestampMs", "oldestMsgFromMe"];
export type HistorySyncOnDemandField = (typeof HISTORY_SYNC_ON_DEMAND_FIELDS)[number];
/** Host-inspectable registry of every name recorded for this surface. */
export declare const HISTORY_SYNC_ON_DEMAND_REGISTRY: Readonly<{
    typeName: "PeerDataOperationRequestType";
    memberName: "HISTORY_SYNC_ON_DEMAND";
    requestFieldName: "historySyncOnDemandRequest";
    fields: readonly ["chatJid", "onDemandMsgCount", "accountLid", "oldestMsgId", "oldestMsgTimestampMs", "oldestMsgFromMe"];
}>;
/**
 * Local bound for `onDemandMsgCount`: a host-side sanity choice, not a
 * recorded wire fact. A single on-demand pull asking for more than this
 * many messages is treated as a caller bug, not a request to encode.
 */
export declare const HISTORY_SYNC_ON_DEMAND_MAX_MSG_COUNT = 100;
/** Caller input for the on-demand history-sync request descriptor. */
export interface HistorySyncOnDemandRequestInput {
    chatJid: string;
    onDemandMsgCount: number;
    accountLid: string;
    oldestMsgId: string;
    oldestMsgTimestampMs: number;
    oldestMsgFromMe: boolean;
}
/** Validated, frozen local descriptor carrying the recorded names plus the validated values. */
export interface HistorySyncOnDemandRequestDescriptor {
    readonly typeName: typeof HISTORY_SYNC_ON_DEMAND_TYPE_NAME;
    readonly memberName: typeof HISTORY_SYNC_ON_DEMAND_MEMBER_NAME;
    readonly requestFieldName: typeof HISTORY_SYNC_ON_DEMAND_REQUEST_FIELD_NAME;
    readonly fields: typeof HISTORY_SYNC_ON_DEMAND_FIELDS;
    readonly chatJid: string;
    readonly onDemandMsgCount: number;
    readonly accountLid: string;
    readonly oldestMsgId: string;
    readonly oldestMsgTimestampMs: number;
    readonly oldestMsgFromMe: boolean;
}
/**
 * Build a validated local descriptor for the recorded on-demand
 * history-sync request. Every field is shape-checked at this boundary;
 * a malformed field is rejected with a structured KernelError naming
 * the field, never coerced. The descriptor is data only — turning it
 * into bytes is refused by `encodeHistorySyncOnDemandRequest`, because
 * no field number or member value is recorded for this surface.
 */
export declare const buildHistorySyncOnDemandRequest: (input: HistorySyncOnDemandRequestInput) => HistorySyncOnDemandRequestDescriptor;
/**
 * Byte-encoding step for the on-demand history-sync request: always
 * refused by name. The member's numeric value and every field number
 * are unrecorded, so any bytes produced here would be invented.
 */
export declare const encodeHistorySyncOnDemandRequest: (descriptor: HistorySyncOnDemandRequestDescriptor) => never;
//# sourceMappingURL=history-sync.d.ts.map