"use strict";
// New-chat message capping info (HB-795 addendum 95): the
// account's quota for starting individual chats, fetched
// over the recorded Mex query. Wire facts: query id
// 27910975521856601 at data path xwa2_message_capping_info
// with input {type: 'INDIVIDUAL_NEW_CHAT_THREAD'}; the
// payload states total_quota / used_quota /
// capping_status (NONE | CAPPED | FIRST_WARNING |
// SECOND_WARNING) and a cycle timestamp. The pushed
// counterpart already lands through the notifications
// service ('message-capping.update'); this service adds
// the on-demand fetch and the full state derivation.
Object.defineProperty(exports, "__esModule", { value: true });
exports.MessageCappingService = exports.parseMessageCappingPayload = exports.MESSAGE_CAPPING_INPUT_TYPE = exports.MESSAGE_CAPPING_FETCH_PATH = exports.MESSAGE_CAPPING_QUERY_ID = exports.MESSAGE_CAPPING_STATUSES = void 0;
const errors_js_1 = require("../kernel/errors.js");
const mex_transport_js_1 = require("./mex-transport.js");
/** Recorded capping statuses (donor state enum). */
exports.MESSAGE_CAPPING_STATUSES = ['NONE', 'CAPPED', 'FIRST_WARNING', 'SECOND_WARNING'];
exports.MESSAGE_CAPPING_QUERY_ID = '27910975521856601';
exports.MESSAGE_CAPPING_FETCH_PATH = 'xwa2_message_capping_info';
exports.MESSAGE_CAPPING_INPUT_TYPE = 'INDIVIDUAL_NEW_CHAT_THREAD';
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
// fix2430 (HB-795 addendum 162): material carrying a
// definitive refusal field — acknowledged:false or a
// present, non-empty error/errors — states its own
// failure, so a lawful quota payload, session port, query
// slot, bus or emit slot riding beside it must not parse
// or construct as success (the notifications judgement).
// An empty refusal (error 0, an empty list, an empty
// string) states nothing, and a throwing accessor is
// unreadable, hence refused, never a raw escape. A
// callable carrier is judged like any other material.
const hasDefinitiveRefusalField = (value) => {
    if ((typeof value !== 'object' && typeof value !== 'function') || value === null) {
        return false;
    }
    try {
        const record = value;
        if (record['acknowledged'] === false) {
            return true;
        }
        const errors = record['errors'];
        if (Array.isArray(errors) ? errors.length > 0 : errors !== undefined && errors !== null && errors !== false && errors !== 0 && errors !== '') {
            return true;
        }
        const error = record['error'];
        return error !== undefined && error !== null && error !== false && error !== 0 && error !== '' && !(Array.isArray(error) && error.length === 0);
    }
    catch {
        return true;
    }
};
/**
 * One quota field, strict like the notifications parse
 * (HB-874): a safe non-negative integer, as a number or a
 * plain decimal string. Absent stays absent; a stated
 * value outside the domain is a malformed payload, never
 * a fabricated 0.
 */
const parseQuota = (value, field) => {
    if (value === undefined) {
        return undefined;
    }
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
        return value;
    }
    if (typeof value === 'string' && /^\d+$/.test(value)) {
        const parsed = Number(value);
        if (Number.isSafeInteger(parsed)) {
            return parsed;
        }
    }
    throw new errors_js_1.KernelError('service/invalid-response', `the message-capping payload stated an unreadable ${field}`, {});
};
const parseStatus = (value) => {
    if (value === undefined) {
        return 'NONE';
    }
    if (typeof value === 'string' && exports.MESSAGE_CAPPING_STATUSES.includes(value)) {
        return value;
    }
    throw new errors_js_1.KernelError('service/invalid-response', 'the message-capping payload stated an unknown capping_status', {});
};
/**
 * The cycle timestamp (epoch seconds): the recorded facts
 * state its presence, not its field name, so it is read
 * only under the two names a cycle stamp takes and a
 * stated-but-unreadable value is dropped rather than
 * guessed — the quotas and status carry the verdict.
 */
const parseCycleTimestampMs = (payload) => {
    // fix2061 (HB-795 addendum 146): the seconds value is
    // capped to the domain whose ×1000 stays a safe integer
    // — a maximal safe-integer stamp surfaced as an unsafe,
    // out-of-Date-range millisecond value. Outside the
    // domain it is dropped like an unreadable value.
    const maxCycleSeconds = Math.floor(Number.MAX_SAFE_INTEGER / 1000);
    for (const field of ['cycle_timestamp', 'timestamp']) {
        const value = payload[field];
        if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= maxCycleSeconds) {
            return value * 1000;
        }
        if (typeof value === 'string' && /^\d+$/.test(value)) {
            const parsed = Number(value);
            if (Number.isSafeInteger(parsed) && parsed > 0 && parsed <= maxCycleSeconds) {
                return parsed * 1000;
            }
        }
    }
    return undefined;
};
/**
 * Normalise one message-capping payload to the public
 * state (HB-795 addendum 95): status, capped, warned and
 * unlimited are derived exactly as recorded; remaining is
 * computed only from two stated quotas.
 */
const parseMessageCappingPayload = (payload) => {
    // fix2430: a payload carrying definitive failure fields
    // is a quota read marked failed — deriving CAPPED from
    // it reported a cap the payload itself disowned. It
    // takes the same invalid-response verdict as a
    // malformed payload, never the NONE an error-only
    // payload used to resolve as.
    if (hasDefinitiveRefusalField(payload)) {
        throw new errors_js_1.KernelError('service/invalid-response', 'a message-capping payload carrying definitive failure fields cannot be read', {});
    }
    if (!isRecord(payload)) {
        throw new errors_js_1.KernelError('service/invalid-response', 'a message-capping payload must be an object', {});
    }
    const totalQuota = parseQuota(payload['total_quota'], 'total_quota');
    const usedQuota = parseQuota(payload['used_quota'], 'used_quota');
    const status = parseStatus(payload['capping_status']);
    const cycleTimestampMs = parseCycleTimestampMs(payload);
    return {
        status,
        capped: status === 'CAPPED',
        warned: status === 'FIRST_WARNING' || status === 'SECOND_WARNING',
        unlimited: totalQuota === undefined,
        ...(totalQuota !== undefined ? { totalQuota } : {}),
        ...(usedQuota !== undefined ? { usedQuota } : {}),
        ...(totalQuota !== undefined && usedQuota !== undefined ? { remaining: Math.max(totalQuota - usedQuota, 0) } : {}),
        ...(cycleTimestampMs !== undefined ? { cycleTimestampMs } : {})
    };
};
exports.parseMessageCappingPayload = parseMessageCappingPayload;
/**
 * Fetch the new-chat message capping state on demand.
 * The fetch rides the generic Mex transport with the
 * recorded query id, data path and input type; every
 * fetched state is emitted as 'message-capping.update',
 * the same event the pushed updates land on.
 */
class MessageCappingService {
    name = 'message-capping';
    mex;
    disposedFlag = false;
    busEmit;
    constructor(port, bus) {
        // fix2430: a port or query slot carrying definitive
        // failure fields is a foundation declared failed —
        // it must not be bound and queried through. The
        // invalid-port verdict is the bus guard's own below;
        // a malformed (non-definitive) port keeps the Mex
        // transport's verdict, so an unreadable query slot
        // is left for that guard to name.
        if (hasDefinitiveRefusalField(port)) {
            throw new errors_js_1.KernelError('service/invalid-port', 'MessageCappingService port carrying definitive failure fields cannot be used', {});
        }
        let querySlot;
        try {
            querySlot = port?.query;
        }
        catch {
            querySlot = undefined;
        }
        if (hasDefinitiveRefusalField(querySlot)) {
            throw new errors_js_1.KernelError('service/invalid-port', 'MessageCappingService port.query carrying definitive failure fields cannot be used', {});
        }
        this.mex = new mex_transport_js_1.MexTransportService(port);
        if (bus !== undefined) {
            if (hasDefinitiveRefusalField(bus)) {
                throw new errors_js_1.KernelError('service/invalid-port', 'MessageCappingService bus carrying definitive failure fields cannot be used', {});
            }
            let emit;
            try {
                emit = bus.emit;
            }
            catch {
                throw new errors_js_1.KernelError('service/invalid-port', 'MessageCappingService bus.emit could not be read', {});
            }
            if (hasDefinitiveRefusalField(emit)) {
                throw new errors_js_1.KernelError('service/invalid-port', 'MessageCappingService bus.emit carrying definitive failure fields cannot be used', {});
            }
            if (typeof emit !== 'function') {
                throw new errors_js_1.KernelError('service/invalid-port', 'MessageCappingService bus must be an event bus with an emit() method', {});
            }
            try {
                this.busEmit = emit.bind(bus);
            }
            catch {
                throw new errors_js_1.KernelError('service/invalid-port', 'MessageCappingService bus.emit could not be bound', {});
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
    /** Fetch the current new-chat capping state and emit it. */
    async fetchNewChatMessageCap() {
        if (this.disposedFlag) {
            throw new errors_js_1.KernelError('service/disposed', 'the message capping service has been disposed', {});
        }
        const payload = await this.mex.executeMexQuery({ type: exports.MESSAGE_CAPPING_INPUT_TYPE }, exports.MESSAGE_CAPPING_QUERY_ID, exports.MESSAGE_CAPPING_FETCH_PATH);
        const state = (0, exports.parseMessageCappingPayload)(payload);
        this.busEmit?.('message-capping.update', {
            ...(state.totalQuota !== undefined ? { cap: state.totalQuota } : {}),
            ...(state.usedQuota !== undefined ? { usedQuota: state.usedQuota } : {}),
            status: state.status,
            capped: state.capped,
            warned: state.warned,
            unlimited: state.unlimited,
            ...(state.remaining !== undefined ? { remaining: state.remaining } : {}),
            ...(state.cycleTimestampMs !== undefined ? { cycleTimestampMs: state.cycleTimestampMs } : {})
        });
        return state;
    }
}
exports.MessageCappingService = MessageCappingService;
//# sourceMappingURL=message-capping.js.map