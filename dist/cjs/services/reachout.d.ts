import type { SessionPort } from '../client/client.js';
import type { TypedBus } from '../bus/bus.js';
import type { ServiceEventMap } from './events-config.js';
import type { DomainService } from './host.js';
/** Recorded enforcement categories (donor state enum). */
export declare const REACHOUT_ENFORCEMENT_TYPES: readonly ["BIZ_COMMERCE_VIOLATION_ALCOHOL", "BIZ_COMMERCE_VIOLATION_ADULT", "BIZ_COMMERCE_VIOLATION_ANIMALS", "BIZ_COMMERCE_VIOLATION_BODY_PARTS_FLUIDS", "BIZ_COMMERCE_VIOLATION_DATING", "BIZ_COMMERCE_VIOLATION_DIGITAL_SERVICES_PRODUCTS", "BIZ_COMMERCE_VIOLATION_DRUGS", "BIZ_COMMERCE_VIOLATION_DRUGS_ONLY_OTC", "BIZ_COMMERCE_VIOLATION_GAMBLING", "BIZ_COMMERCE_VIOLATION_HEALTHCARE", "BIZ_COMMERCE_VIOLATION_REAL_FAKE_CURRENCY", "BIZ_COMMERCE_VIOLATION_SUPPLEMENTS", "BIZ_COMMERCE_VIOLATION_TOBACCO", "BIZ_COMMERCE_VIOLATION_VIOLENT_CONTENT", "BIZ_COMMERCE_VIOLATION_WEAPONS", "BIZ_QUALITY", "DEFAULT", "WEB_COMPANION_ONLY"];
export type ReachoutEnforcementType = (typeof REACHOUT_ENFORCEMENT_TYPES)[number];
export interface ReachoutTimelockState {
    isActive: boolean;
    /** Epoch milliseconds the enforcement ends; absent when unrestricted or unstated. */
    timeEnforcementEndsMs?: number;
    enforcementType: ReachoutEnforcementType;
}
export declare const REACHOUT_TIMELOCK_QUERY_ID = "23983697327930364";
export declare const REACHOUT_TIMELOCK_FETCH_PATH = "xwa2_fetch_account_reachout_timelock";
export declare const REACHOUT_TIMELOCK_NOTIFY_PATH = "xwa2_notify_account_reachout_timelock";
export declare const REACHOUT_TIMELOCK_NOTIFY_OPERATION = "NotificationUserReachoutTimelockUpdate";
/**
 * Normalise one reachout payload (fetch result or
 * notification body) to the public state. An inactive
 * payload always reads as unrestricted (DEFAULT, no
 * expiry); an active payload without a stated expiry
 * defaults to now + 60s, the recorded client behaviour.
 */
export declare const parseReachoutTimelockPayload: (payload: unknown, nowMs?: number) => ReachoutTimelockState;
/**
 * Fetch + observe the account reachout timelock. The
 * fetch rides the generic Mex transport with the recorded
 * query id and data path; every fetched state is emitted
 * as 'reachout-timelock.update'. Pushed updates arrive
 * through the notifications service, which emits the same
 * event from the same parser.
 */
export declare class ReachoutTimelockService implements DomainService {
    private readonly nowMs;
    readonly name = "reachout-timelock";
    private readonly mex;
    private disposedFlag;
    private readonly busEmit;
    constructor(port: SessionPort, bus?: TypedBus<ServiceEventMap>, nowMs?: () => number);
    start(): void;
    dispose(): void;
    /** Fetch the current reachout timelock state and emit it. */
    fetchAccountReachoutTimelock(): Promise<ReachoutTimelockState>;
}
//# sourceMappingURL=reachout.d.ts.map