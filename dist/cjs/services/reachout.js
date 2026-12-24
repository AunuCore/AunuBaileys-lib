"use strict";
// Account reachout-timelock (HB-1088 allocation, batch
// 3.0.28): the server's outbound-reach restriction state,
// fetched over the recorded Mex query and pushed by the
// recorded Mex notification operation. Wire facts: query
// id 23983697327930364 at data path
// xwa2_fetch_account_reachout_timelock with empty
// variables; the notification operation
// NotificationUserReachoutTimelockUpdate carries the same
// payload under xwa2_notify_account_reachout_timelock.
// Payload fields: is_active, time_enforcement_ends
// (epoch seconds as a string; '0' or absent = no stated
// expiry), enforcement_type.
Object.defineProperty(exports, "__esModule", { value: true });
exports.ReachoutTimelockService = exports.parseReachoutTimelockPayload = exports.REACHOUT_TIMELOCK_NOTIFY_OPERATION = exports.REACHOUT_TIMELOCK_NOTIFY_PATH = exports.REACHOUT_TIMELOCK_FETCH_PATH = exports.REACHOUT_TIMELOCK_QUERY_ID = exports.REACHOUT_ENFORCEMENT_TYPES = void 0;
const errors_js_1 = require("../kernel/errors.js");
const mex_transport_js_1 = require("./mex-transport.js");
/** Recorded enforcement categories (donor state enum). */
exports.REACHOUT_ENFORCEMENT_TYPES = [
    'BIZ_COMMERCE_VIOLATION_ALCOHOL',
    'BIZ_COMMERCE_VIOLATION_ADULT',
    'BIZ_COMMERCE_VIOLATION_ANIMALS',
    'BIZ_COMMERCE_VIOLATION_BODY_PARTS_FLUIDS',
    'BIZ_COMMERCE_VIOLATION_DATING',
    'BIZ_COMMERCE_VIOLATION_DIGITAL_SERVICES_PRODUCTS',
    'BIZ_COMMERCE_VIOLATION_DRUGS',
    'BIZ_COMMERCE_VIOLATION_DRUGS_ONLY_OTC',
    'BIZ_COMMERCE_VIOLATION_GAMBLING',
    'BIZ_COMMERCE_VIOLATION_HEALTHCARE',
    'BIZ_COMMERCE_VIOLATION_REAL_FAKE_CURRENCY',
    'BIZ_COMMERCE_VIOLATION_SUPPLEMENTS',
    'BIZ_COMMERCE_VIOLATION_TOBACCO',
    'BIZ_COMMERCE_VIOLATION_VIOLENT_CONTENT',
    'BIZ_COMMERCE_VIOLATION_WEAPONS',
    'BIZ_QUALITY',
    'DEFAULT',
    'WEB_COMPANION_ONLY'
];
exports.REACHOUT_TIMELOCK_QUERY_ID = '23983697327930364';
exports.REACHOUT_TIMELOCK_FETCH_PATH = 'xwa2_fetch_account_reachout_timelock';
exports.REACHOUT_TIMELOCK_NOTIFY_PATH = 'xwa2_notify_account_reachout_timelock';
exports.REACHOUT_TIMELOCK_NOTIFY_OPERATION = 'NotificationUserReachoutTimelockUpdate';
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
// fix2493 (HB-856 addendum 8): the definitive failure
// fields — acknowledged false, or a non-empty
// error/errors — beside lawful material mark that
// material's read as failed. A throwing accessor is a
// failure verdict.
const hasDefinitiveFailureFields = (value) => {
    if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
        return false;
    }
    try {
        const record = value;
        if (record.acknowledged === false) {
            return true;
        }
        const isRefusal = (field) => field !== undefined && field !== null && field !== false && field !== 0 && field !== '' && !(Array.isArray(field) && field.length === 0);
        return isRefusal(record.error) || isRefusal(record.errors);
    }
    catch {
        return true;
    }
};
const parseEnforcementType = (value) => typeof value === 'string' && exports.REACHOUT_ENFORCEMENT_TYPES.includes(value)
    ? value
    : 'DEFAULT';
const parseEnforcementEnds = (value) => {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
        return Math.floor(value) * 1000;
    }
    if (typeof value === 'string' && value !== '0' && /^\d+$/.test(value)) {
        const seconds = Number.parseInt(value, 10);
        return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined;
    }
    return undefined;
};
/**
 * Normalise one reachout payload (fetch result or
 * notification body) to the public state. An inactive
 * payload always reads as unrestricted (DEFAULT, no
 * expiry); an active payload without a stated expiry
 * defaults to now + 60s, the recorded client behaviour.
 */
const parseReachoutTimelockPayload = (payload, nowMs = Date.now()) => {
    // fix2493 (HB-856 addendum 8): a payload carrying
    // definitive failure fields is a payload read marked
    // failed — it never reads as active (or inactive)
    // from beside its own refusal.
    if (hasDefinitiveFailureFields(payload) || !isRecord(payload)) {
        throw new errors_js_1.KernelError('reachout/invalid-payload', 'a reachout timelock payload must be an object', {});
    }
    if (payload['is_active'] !== true) {
        return { isActive: false, enforcementType: 'DEFAULT' };
    }
    return {
        isActive: true,
        timeEnforcementEndsMs: parseEnforcementEnds(payload['time_enforcement_ends']) ?? nowMs + 60_000,
        enforcementType: parseEnforcementType(payload['enforcement_type'])
    };
};
exports.parseReachoutTimelockPayload = parseReachoutTimelockPayload;
/**
 * Fetch + observe the account reachout timelock. The
 * fetch rides the generic Mex transport with the recorded
 * query id and data path; every fetched state is emitted
 * as 'reachout-timelock.update'. Pushed updates arrive
 * through the notifications service, which emits the same
 * event from the same parser.
 */
class ReachoutTimelockService {
    nowMs;
    name = 'reachout-timelock';
    mex;
    disposedFlag = false;
    busEmit;
    constructor(port, bus, nowMs = () => Date.now()) {
        this.nowMs = nowMs;
        this.mex = new mex_transport_js_1.MexTransportService(port);
        if (bus !== undefined) {
            let emit;
            try {
                emit = bus.emit;
            }
            catch {
                throw new errors_js_1.KernelError('service/invalid-port', 'ReachoutTimelockService bus.emit could not be read', {});
            }
            if (typeof emit !== 'function') {
                throw new errors_js_1.KernelError('service/invalid-port', 'ReachoutTimelockService bus must be an event bus with an emit() method', {});
            }
            try {
                this.busEmit = emit.bind(bus);
            }
            catch {
                throw new errors_js_1.KernelError('service/invalid-port', 'ReachoutTimelockService bus.emit could not be bound', {});
            }
        }
    }
    start() {
        this.disposedFlag = false;
        this.mex.start();
    }
    dispose() {
        this.disposedFlag = true;
        this.mex.dispose();
    }
    /** Fetch the current reachout timelock state and emit it. */
    async fetchAccountReachoutTimelock() {
        if (this.disposedFlag) {
            throw new errors_js_1.KernelError('service/disposed', 'the reachout timelock service has been disposed', {});
        }
        const payload = await this.mex.executeMexQuery({}, exports.REACHOUT_TIMELOCK_QUERY_ID, exports.REACHOUT_TIMELOCK_FETCH_PATH);
        const state = (0, exports.parseReachoutTimelockPayload)(payload, this.nowMs());
        this.busEmit?.('reachout-timelock.update', state);
        return state;
    }
}
exports.ReachoutTimelockService = ReachoutTimelockService;
//# sourceMappingURL=reachout.js.map