"use strict";
// Payment reminder and split-payment builders (D-1475-C).
//
// Shape honesty: this tree records no native payment, payment-invite
// or reminder message shape — the content catalog carries no entry for
// the family and the message encoder carries no field for it, so no
// native field number is invented here. What the tree does encode,
// and what these builders honestly ride, is:
// - money: the product shape's money convention (a currency code
//   string plus an amount in thousandths of the major unit), and
// - transport: the interactive message shape, whose flow params slot
//   carries a structured JSON payload by design. Every builder emits
//   an interactive content value whose params slot carries the
//   validated payment payload, so the output encodes and decodes
//   through the existing message proto path and the payload is
//   recovered verbatim by readPaymentContent.
// A native payment message field stays deferred until a shape for it
// is recorded in the catalog.
//
// The family offset recorded for this surface is 1000: the numeric
// code of every enum value below is the offset plus the value's index
// in its list, and the codes ride inside the JSON payload.
//
// All builders are pure (no I/O, no state) and every malformed input
// is rejected at the boundary with a structured KernelError whose code
// starts with 'payment/'. Nothing is silently coerced.
Object.defineProperty(exports, "__esModule", { value: true });
exports.readPaymentContent = exports.buildPaymentReminder = exports.buildSplitPaymentUpdate = exports.buildEqualSplitPayment = exports.MAX_EQUAL_SPLIT_PARTICIPANTS = exports.buildSplitPayment = exports.MAX_SPLIT_PARTICIPANTS = exports.readMoney = exports.money = exports.isReminderStatus = exports.isReminderFrequency = exports.isSplitPaymentStatus = exports.REMINDER_STATUSES = exports.REMINDER_FREQUENCIES = exports.SPLIT_PAYMENT_STATUSES = exports.PAYMENT_FIELD_OFFSET = void 0;
const errors_js_1 = require("../kernel/errors.js");
// ---- errors -----------------------------------------------------------------
const fail = (code, message, context) => {
    throw new errors_js_1.KernelError(`payment/${code}`, message, context);
};
// HB-1004 addendum 243: Array.isArray itself throws on a
// revoked proxy; the shape probe is guarded so a revoked
// host value takes the site's structured refusal instead
// of a raw TypeError.
const isRecord = (value) => {
    try {
        return typeof value === 'object' && value !== null && !Array.isArray(value);
    }
    catch {
        return false;
    }
};
const reqRecord = (value, code, what) => {
    if (!isRecord(value)) {
        fail(code, `${what} must be an object`, { what });
    }
    return value;
};
/**
 * fix2500 (HB-982 addendum 271) / fix2501 (addendum 272):
 * whether lawful payment material carries the definitive
 * failure fields — acknowledged false, or a non-empty
 * error/errors — beside the material itself. Such
 * material is a read its port marked failed, so the
 * builder site refuses it with its own path verdict. The
 * empty spellings (0, '', []) stay non-definitive, and
 * an unreadable field is no data, not a failure verdict.
 */
const hasDefinitiveFailureFields = (value) => {
    if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
        return false;
    }
    try {
        const record = value;
        if (record.acknowledged === false) {
            return true;
        }
        const error = record.error;
        const errors = record.errors;
        return ((error !== undefined && error !== null && error !== false && error !== 0 && error !== '' && !(Array.isArray(error) && error.length === 0)) ||
            (errors !== undefined && errors !== null && errors !== false && errors !== 0 && errors !== '' && !(Array.isArray(errors) && errors.length === 0)));
    }
    catch {
        return false;
    }
};
/** HB-982 addendum 47: longest payment string (ids, titles, notes) accepted — 100.000-char values rode into the built payload whole. */
const MAX_PAYMENT_STRING_LENGTH = 65_536;
const reqString = (value, code, what) => {
    // HB-1018 addendum 41: blank or control-bearing request
    // ids, participants and titles name no payment.
    if (typeof value !== 'string' || value.length > MAX_PAYMENT_STRING_LENGTH || value.trim().length === 0 || /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(value)) {
        fail(code, `${what} must be a non-empty string within the length cap`, { what });
    }
    return value;
};
const optString = (value, code, what) => {
    if (value === undefined) {
        return undefined;
    }
    return reqString(value, code, what);
};
/**
 * The epoch-second ceiling the wire domain enforces on the
 * receive side (MAX_WIRE_TIMESTAMP_SECONDS in messages.ts,
 * 2100-01-01T00:00:00Z). HB-974 addendum 46: the payment
 * builders enforce the same ceiling — a millisecond-epoch
 * value (~1.7e12) or MAX_SAFE_INTEGER used to ride into
 * the payload verbatim as an absurd expiry a peer would
 * clamp or reinterpret in silence.
 */
const MAX_EPOCH_SECONDS = 4_102_444_800;
/** Timestamps and expiries: finite, non-negative, exactly representable integers inside the epoch domain. */
const optTimestamp = (value, code, what) => {
    if (value === undefined) {
        return undefined;
    }
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > MAX_EPOCH_SECONDS) {
        fail(code, `${what} must be a finite non-negative integer within the epoch domain when present`, { what });
    }
    return value;
};
// ---- enums --------------------------------------------------------------------
/** Recorded field offset for this payment family; enum codes start here. */
exports.PAYMENT_FIELD_OFFSET = 1000;
exports.SPLIT_PAYMENT_STATUSES = ['pending', 'partially-paid', 'paid', 'cancelled', 'expired'];
exports.REMINDER_FREQUENCIES = ['once', 'daily', 'weekly', 'monthly'];
exports.REMINDER_STATUSES = ['scheduled', 'sent', 'cancelled', 'completed'];
const isSplitPaymentStatus = (value) => typeof value === 'string' && exports.SPLIT_PAYMENT_STATUSES.includes(value);
exports.isSplitPaymentStatus = isSplitPaymentStatus;
const isReminderFrequency = (value) => typeof value === 'string' && exports.REMINDER_FREQUENCIES.includes(value);
exports.isReminderFrequency = isReminderFrequency;
const isReminderStatus = (value) => typeof value === 'string' && exports.REMINDER_STATUSES.includes(value);
exports.isReminderStatus = isReminderStatus;
const statusCodeOf = (values, value) => exports.PAYMENT_FIELD_OFFSET + values.indexOf(value);
const reqSplitStatus = (value, what) => {
    if (!(0, exports.isSplitPaymentStatus)(value)) {
        fail('invalid-status', `${what} must be one of: ${exports.SPLIT_PAYMENT_STATUSES.join(', ')}`, { what });
    }
    return value;
};
const reqReminderStatus = (value, what) => {
    if (!(0, exports.isReminderStatus)(value)) {
        fail('invalid-status', `${what} must be one of: ${exports.REMINDER_STATUSES.join(', ')}`, { what });
    }
    return value;
};
const reqReminderFrequency = (value, what) => {
    if (!(0, exports.isReminderFrequency)(value)) {
        fail('invalid-reminder', `${what} must be one of: ${exports.REMINDER_FREQUENCIES.join(', ')}`, { what });
    }
    return value;
};
const CURRENCY_PATTERN = /^[A-Z]{3}$/;
const MAX_AMOUNT1000 = Number.MAX_SAFE_INTEGER;
const checkCurrency = (value, what) => {
    if (typeof value !== 'string' || !CURRENCY_PATTERN.test(value)) {
        fail('invalid-money', `${what} must be a three-letter uppercase currency code`, { what });
    }
    return value;
};
/**
 * Build a money value from a major-unit amount. Negative, non-finite
 * and over-precise amounts (more than three decimal places, which the
 * thousandths wire form cannot represent) are rejected, never rounded
 * silently.
 */
const money = (amount, currencyCode) => {
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) {
        fail('invalid-money', 'a money amount must be a finite non-negative number', { amount: String(amount) });
    }
    const currency = checkCurrency(currencyCode, 'money currency');
    const scaled = amount * 1000;
    const amount1000 = Math.round(scaled);
    if (Math.abs(scaled - amount1000) > 1e-6 || amount1000 > MAX_AMOUNT1000) {
        fail('invalid-money', 'a money amount carries more precision than the thousandths form can hold', { amount: String(amount) });
    }
    return { currencyCode: currency, amount1000 };
};
exports.money = money;
const readAmount1000 = (value, what) => {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
        fail('invalid-money', `${what} must be a finite non-negative integer in thousandths`, { what });
    }
    return value;
};
/**
 * Guarded reader for money values arriving as unknown data. Accepts
 * the canonical shape ({ currencyCode, amount1000 }), the product
 * shape's field name ({ currencyCode, priceAmount1000 }) and a
 * major-unit form ({ currency | currencyCode, amount }); anything
 * else is a structured rejection.
 */
const readMoney = (value) => {
    if (hasDefinitiveFailureFields(value)) {
        fail('invalid-money', 'money must not carry definitive failure fields', { what: 'money' });
    }
    const record = reqRecord(value, 'invalid-money', 'money');
    const currency = checkCurrency(record['currencyCode'] ?? record['currency'], 'money currency');
    if (record['amount1000'] !== undefined) {
        return { currencyCode: currency, amount1000: readAmount1000(record['amount1000'], 'money.amount1000') };
    }
    if (record['priceAmount1000'] !== undefined) {
        return { currencyCode: currency, amount1000: readAmount1000(record['priceAmount1000'], 'money.priceAmount1000') };
    }
    if (record['amount'] !== undefined) {
        return (0, exports.money)(record['amount'], currency);
    }
    return fail('invalid-money', 'money needs an amount1000, priceAmount1000 or amount field');
};
exports.readMoney = readMoney;
const reqPositiveMoney = (value, code, what) => {
    // fix2500/fix2501: an amount layer's definitive verdict
    // is the calling builder's own, judged before readMoney.
    if (hasDefinitiveFailureFields(value)) {
        fail(code, `${what} must not carry definitive failure fields`, { what });
    }
    const parsed = (0, exports.readMoney)(value);
    if (parsed.amount1000 <= 0) {
        fail(code, `${what} must be a positive amount`, { what });
    }
    return parsed;
};
/** Plain major-unit rendering for the human-readable body text: 50000 thousandths in IDR renders as "IDR 50". */
const formatMoney = (value) => {
    const whole = Math.floor(value.amount1000 / 1000);
    const fraction = value.amount1000 % 1000;
    if (fraction === 0) {
        return `${value.currencyCode} ${whole}`;
    }
    const fractionText = String(fraction).padStart(3, '0').replace(/0+$/, '');
    return `${value.currencyCode} ${whole}.${fractionText}`;
};
const toContent = (heading, bodyLines, payload) => {
    return {
        interactive: {
            headerTitle: heading,
            bodyText: bodyLines.join('\n'),
            messageParamsJson: JSON.stringify(payload)
        }
    };
};
/** HB-982 addendum 47: split-payment participant cap, mirroring the equal-split cap — 5.000 participants built a 354 KB payload whole. */
exports.MAX_SPLIT_PARTICIPANTS = 256;
const readParticipants = (value, currencyCode) => {
    if (hasDefinitiveFailureFields(value)) {
        fail('invalid-split-payment', 'splitPayment.participants must not carry definitive failure fields');
    }
    if (!Array.isArray(value) || value.length === 0) {
        fail('invalid-split-payment', 'splitPayment.participants must be a non-empty array');
    }
    if (value.length > exports.MAX_SPLIT_PARTICIPANTS) {
        fail('invalid-split-payment', `splitPayment accepts at most ${exports.MAX_SPLIT_PARTICIPANTS} participants`, {
            count: value.length
        });
    }
    const seen = new Set();
    const participants = [];
    for (const entry of value) {
        if (participants.length >= exports.MAX_SPLIT_PARTICIPANTS) {
            fail('invalid-split-payment', `splitPayment accepts at most ${exports.MAX_SPLIT_PARTICIPANTS} participants`);
        }
        if (hasDefinitiveFailureFields(entry)) {
            fail('invalid-split-payment', 'splitPayment.participants[] must not carry definitive failure fields');
        }
        const record = reqRecord(entry, 'invalid-split-payment', 'splitPayment.participants[]');
        const participant = reqString(record['participant'], 'invalid-split-payment', 'splitPayment.participants[].participant');
        if (seen.has(participant)) {
            fail('invalid-split-payment', `split payment participant "${participant}" appears twice`, { participant });
        }
        seen.add(participant);
        const amount = reqPositiveMoney(record['amount'], 'invalid-split-payment', 'splitPayment.participants[].amount');
        if (amount.currencyCode !== currencyCode) {
            fail('invalid-split-payment', 'every split share must use the total currency', { participant });
        }
        participants.push({ participant, amount });
    }
    return participants;
};
const validateSplitPayload = (record) => {
    if (hasDefinitiveFailureFields(record)) {
        fail('invalid-split-payment', 'splitPayment must not carry definitive failure fields', { what: 'splitPayment' });
    }
    const requestId = reqString(record['requestId'], 'invalid-split-payment', 'splitPayment.requestId');
    const total = reqPositiveMoney(record['total'], 'invalid-split-payment', 'splitPayment.total');
    const participants = readParticipants(record['participants'], total.currencyCode);
    let sum = 0;
    for (const entry of participants) {
        sum += entry.amount.amount1000;
    }
    if (sum !== total.amount1000) {
        fail('invalid-split-payment', 'split shares must add up to the total', { total: total.amount1000, sum });
    }
    const status = record['status'] === undefined ? 'pending' : reqSplitStatus(record['status'], 'splitPayment.status');
    const payload = {
        kind: 'split-payment',
        version: 1,
        requestId,
        status: status,
        statusCode: statusCodeOf(exports.SPLIT_PAYMENT_STATUSES, status),
        total,
        participants
    };
    const title = optString(record['title'], 'invalid-split-payment', 'splitPayment.title');
    if (title !== undefined) {
        payload.title = title;
    }
    const note = optString(record['note'], 'invalid-split-payment', 'splitPayment.note');
    if (note !== undefined) {
        payload.note = note;
    }
    const expiresAt = optTimestamp(record['expiresAt'], 'invalid-split-payment', 'splitPayment.expiresAt');
    if (expiresAt !== undefined) {
        payload.expiresAt = expiresAt;
    }
    return payload;
};
/** Build a split-payment request: one total, split into per-participant shares that must add up to it. */
const buildSplitPayment = (input) => {
    const record = reqRecord(input, 'invalid-split-payment', 'splitPayment');
    const payload = validateSplitPayload(record);
    const lines = [`Total: ${formatMoney(payload.total)}`];
    for (const entry of payload.participants) {
        lines.push(`${entry.participant}: ${formatMoney(entry.amount)}`);
    }
    if (payload.note !== undefined) {
        lines.push(payload.note);
    }
    return { payload, content: toContent(payload.title ?? 'Split payment', lines, payload) };
};
exports.buildSplitPayment = buildSplitPayment;
/** Local cap on equal-split participants (invariant A: every collection is bounded). */
exports.MAX_EQUAL_SPLIT_PARTICIPANTS = 256;
/**
 * Build a split payment whose shares are computed from the total:
 * the host no longer hand-divides the amount (the classic failure
 * is shares that do not add up to the total, which buildSplitPayment
 * then refuses). The division is exact in thousandths — every share
 * is floor(total / n) and the remainder is distributed one
 * thousandth at a time to the first participants, in order, so the
 * shares always sum to the total. A total too small to give every
 * participant a positive share is refused by buildSplitPayment's
 * own positive-share guard.
 */
const buildEqualSplitPayment = (input) => {
    const record = reqRecord(input, 'invalid-split-payment', 'equalSplitPayment');
    // fix2500: the equal-split input, total and participants
    // layers refuse definitive material with this builder's
    // verdict, before the computed shares are rebuilt.
    if (hasDefinitiveFailureFields(record) || hasDefinitiveFailureFields(record['total']) || hasDefinitiveFailureFields(record['participants'])) {
        fail('invalid-split-payment', 'equalSplitPayment must not carry definitive failure fields', { what: 'equalSplitPayment' });
    }
    const total = (0, exports.readMoney)(record['total']);
    const rawParticipants = Array.isArray(record['participants']) ? record['participants'] : [];
    if (rawParticipants.length === 0) {
        fail('invalid-split-payment', 'equalSplitPayment.participants must be a non-empty array of participant identifiers');
    }
    if (rawParticipants.length > exports.MAX_EQUAL_SPLIT_PARTICIPANTS) {
        fail('invalid-split-payment', `equalSplitPayment accepts at most ${exports.MAX_EQUAL_SPLIT_PARTICIPANTS} participants`, {
            count: rawParticipants.length
        });
    }
    const count = rawParticipants.length;
    const base = Math.floor(total.amount1000 / count);
    const remainder = total.amount1000 - base * count;
    const participants = rawParticipants.map((participant, index) => ({
        participant,
        amount: { currencyCode: total.currencyCode, amount1000: base + (index < remainder ? 1 : 0) }
    }));
    return (0, exports.buildSplitPayment)({
        ...record,
        total,
        participants: participants
    });
};
exports.buildEqualSplitPayment = buildEqualSplitPayment;
const validateSplitUpdatePayload = (record) => {
    if (hasDefinitiveFailureFields(record)) {
        fail('invalid-split-payment', 'splitPaymentUpdate must not carry definitive failure fields', { what: 'splitPaymentUpdate' });
    }
    const requestId = reqString(record['requestId'], 'invalid-split-payment', 'splitPaymentUpdate.requestId');
    if (record['status'] === undefined) {
        fail('invalid-split-payment', 'splitPaymentUpdate.status is required');
    }
    const status = reqSplitStatus(record['status'], 'splitPaymentUpdate.status');
    const payload = {
        kind: 'split-payment-update',
        version: 1,
        requestId,
        status,
        statusCode: statusCodeOf(exports.SPLIT_PAYMENT_STATUSES, status)
    };
    const participant = optString(record['participant'], 'invalid-split-payment', 'splitPaymentUpdate.participant');
    if (participant !== undefined) {
        payload.participant = participant;
    }
    if (record['amount'] !== undefined) {
        payload.amount = reqPositiveMoney(record['amount'], 'invalid-split-payment', 'splitPaymentUpdate.amount');
    }
    const note = optString(record['note'], 'invalid-split-payment', 'splitPaymentUpdate.note');
    if (note !== undefined) {
        payload.note = note;
    }
    const updatedAt = optTimestamp(record['updatedAt'], 'invalid-split-payment', 'splitPaymentUpdate.updatedAt');
    if (updatedAt !== undefined) {
        payload.updatedAt = updatedAt;
    }
    return payload;
};
/** Build an update to an existing split payment (a status change, optionally one participant's share). */
const buildSplitPaymentUpdate = (input) => {
    const record = reqRecord(input, 'invalid-split-payment', 'splitPaymentUpdate');
    const payload = validateSplitUpdatePayload(record);
    const lines = [`Split ${payload.requestId}: ${payload.status}`];
    if (payload.participant !== undefined && payload.amount !== undefined) {
        lines.push(`${payload.participant}: ${formatMoney(payload.amount)}`);
    }
    else if (payload.participant !== undefined) {
        lines.push(payload.participant);
    }
    else if (payload.amount !== undefined) {
        lines.push(formatMoney(payload.amount));
    }
    if (payload.note !== undefined) {
        lines.push(payload.note);
    }
    return { payload, content: toContent('Split payment update', lines, payload) };
};
exports.buildSplitPaymentUpdate = buildSplitPaymentUpdate;
const validateReminderPayload = (record) => {
    if (hasDefinitiveFailureFields(record)) {
        fail('invalid-reminder', 'paymentReminder must not carry definitive failure fields', { what: 'paymentReminder' });
    }
    const referenceId = reqString(record['referenceId'], 'invalid-reminder', 'paymentReminder.referenceId');
    const amount = reqPositiveMoney(record['amount'], 'invalid-reminder', 'paymentReminder.amount');
    const frequency = reqReminderFrequency(record['frequency'], 'paymentReminder.frequency');
    const status = record['status'] === undefined ? 'scheduled' : reqReminderStatus(record['status'], 'paymentReminder.status');
    const payload = {
        kind: 'payment-reminder',
        version: 1,
        referenceId,
        amount,
        frequency,
        frequencyCode: statusCodeOf(exports.REMINDER_FREQUENCIES, frequency),
        status: status,
        statusCode: statusCodeOf(exports.REMINDER_STATUSES, status)
    };
    const recipient = optString(record['recipient'], 'invalid-reminder', 'paymentReminder.recipient');
    if (recipient !== undefined) {
        payload.recipient = recipient;
    }
    const dueAt = optTimestamp(record['dueAt'], 'invalid-reminder', 'paymentReminder.dueAt');
    if (dueAt !== undefined) {
        payload.dueAt = dueAt;
    }
    const note = optString(record['note'], 'invalid-reminder', 'paymentReminder.note');
    if (note !== undefined) {
        payload.note = note;
    }
    return payload;
};
/** Build a payment reminder for one amount on a repeating (or one-off) schedule. */
const buildPaymentReminder = (input) => {
    const record = reqRecord(input, 'invalid-reminder', 'paymentReminder');
    const payload = validateReminderPayload(record);
    const lines = [`Amount: ${formatMoney(payload.amount)}`, `Frequency: ${payload.frequency}`, `Status: ${payload.status}`];
    if (payload.note !== undefined) {
        lines.push(payload.note);
    }
    return { payload, content: toContent('Payment reminder', lines, payload) };
};
exports.buildPaymentReminder = buildPaymentReminder;
// ---- reading back ------------------------------------------------------------------------
/**
 * Recover and fully re-validate a payment payload from a content value
 * (typically the parsed form of a message built here). Content that is
 * not an interactive payment carrier, carries unparseable params, or
 * carries a payload that fails the builder validation is rejected
 * with a structured error — never returned half-checked.
 */
const readPaymentContent = (content) => {
    const record = reqRecord(content, 'invalid-payload', 'payment content');
    const interactive = record['interactive'];
    if (!isRecord(interactive)) {
        fail('invalid-payload', 'payment content must be an interactive content value');
    }
    const params = interactive['messageParamsJson'];
    if (typeof params !== 'string' || params.length === 0) {
        fail('invalid-payload', 'payment content carries no params payload');
    }
    let parsed;
    try {
        parsed = JSON.parse(params);
    }
    catch {
        fail('invalid-payload', 'payment content params are not valid JSON');
    }
    const payloadRecord = reqRecord(parsed, 'invalid-payload', 'payment payload');
    if (payloadRecord['version'] !== 1) {
        fail('invalid-payload', 'payment payload version must be 1');
    }
    switch (payloadRecord['kind']) {
        case 'split-payment':
            return validateSplitPayload(payloadRecord);
        case 'split-payment-update':
            return validateSplitUpdatePayload(payloadRecord);
        case 'payment-reminder':
            return validateReminderPayload(payloadRecord);
        default:
            return fail('invalid-payload', `unknown payment payload kind "${String(payloadRecord['kind'])}"`);
    }
};
exports.readPaymentContent = readPaymentContent;
//# sourceMappingURL=payment.js.map