import type { SessionPort } from '../client/client.js';
import type { TypedBus } from '../bus/bus.js';
import type { ServiceEventMap } from './events-config.js';
import type { DomainService } from './host.js';
/** Recorded capping statuses (donor state enum). */
export declare const MESSAGE_CAPPING_STATUSES: readonly ["NONE", "CAPPED", "FIRST_WARNING", "SECOND_WARNING"];
export type MessageCappingStatus = (typeof MESSAGE_CAPPING_STATUSES)[number];
export interface MessageCappingState {
    /** The recorded status; 'NONE' when the payload states none. */
    status: MessageCappingStatus;
    /** True when the status is CAPPED. */
    capped: boolean;
    /** True on FIRST_WARNING / SECOND_WARNING. */
    warned: boolean;
    /** True when no total quota is stated (no cap applies). */
    unlimited: boolean;
    /** Stated total quota for the cycle, when present. */
    totalQuota?: number;
    /** Stated used quota for the cycle, when present. */
    usedQuota?: number;
    /** total - used, floored at 0; present only when both quotas are stated. */
    remaining?: number;
    /** Epoch milliseconds of the stated cycle timestamp, when present. */
    cycleTimestampMs?: number;
}
export declare const MESSAGE_CAPPING_QUERY_ID = "27910975521856601";
export declare const MESSAGE_CAPPING_FETCH_PATH = "xwa2_message_capping_info";
export declare const MESSAGE_CAPPING_INPUT_TYPE = "INDIVIDUAL_NEW_CHAT_THREAD";
/**
 * Normalise one message-capping payload to the public
 * state (HB-795 addendum 95): status, capped, warned and
 * unlimited are derived exactly as recorded; remaining is
 * computed only from two stated quotas.
 */
export declare const parseMessageCappingPayload: (payload: unknown) => MessageCappingState;
/**
 * Fetch the new-chat message capping state on demand.
 * The fetch rides the generic Mex transport with the
 * recorded query id, data path and input type; every
 * fetched state is emitted as 'message-capping.update',
 * the same event the pushed updates land on.
 */
export declare class MessageCappingService implements DomainService {
    readonly name = "message-capping";
    private readonly mex;
    private disposedFlag;
    private readonly busEmit;
    constructor(port: SessionPort, bus?: TypedBus<ServiceEventMap>);
    start(): void;
    dispose(): void;
    /** Fetch the current new-chat capping state and emit it. */
    fetchNewChatMessageCap(): Promise<MessageCappingState>;
}
//# sourceMappingURL=message-capping.d.ts.map