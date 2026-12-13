import type { ContentInput } from './message-proto.js';
/** Recorded field offset for this payment family; enum codes start here. */
export declare const PAYMENT_FIELD_OFFSET = 1000;
export declare const SPLIT_PAYMENT_STATUSES: readonly ["pending", "partially-paid", "paid", "cancelled", "expired"];
export type SplitPaymentStatus = (typeof SPLIT_PAYMENT_STATUSES)[number];
export declare const REMINDER_FREQUENCIES: readonly ["once", "daily", "weekly", "monthly"];
export type ReminderFrequency = (typeof REMINDER_FREQUENCIES)[number];
export declare const REMINDER_STATUSES: readonly ["scheduled", "sent", "cancelled", "completed"];
export type ReminderStatus = (typeof REMINDER_STATUSES)[number];
export declare const isSplitPaymentStatus: (value: unknown) => value is SplitPaymentStatus;
export declare const isReminderFrequency: (value: unknown) => value is ReminderFrequency;
export declare const isReminderStatus: (value: unknown) => value is ReminderStatus;
/**
 * Structured money in the tree's product-shape convention: a currency
 * code plus the amount in thousandths of the major unit, so a value
 * never carries more precision than the wire form can hold.
 */
export interface MoneyValue {
    currencyCode: string;
    amount1000: number;
}
/**
 * Build a money value from a major-unit amount. Negative, non-finite
 * and over-precise amounts (more than three decimal places, which the
 * thousandths wire form cannot represent) are rejected, never rounded
 * silently.
 */
export declare const money: (amount: unknown, currencyCode: unknown) => MoneyValue;
/**
 * Guarded reader for money values arriving as unknown data. Accepts
 * the canonical shape ({ currencyCode, amount1000 }), the product
 * shape's field name ({ currencyCode, priceAmount1000 }) and a
 * major-unit form ({ currency | currencyCode, amount }); anything
 * else is a structured rejection.
 */
export declare const readMoney: (value: unknown) => MoneyValue;
export interface SplitPaymentParticipant {
    participant: string;
    amount: MoneyValue;
}
export interface SplitPaymentPayload {
    kind: 'split-payment';
    version: 1;
    requestId: string;
    status: SplitPaymentStatus;
    statusCode: number;
    total: MoneyValue;
    participants: SplitPaymentParticipant[];
    title?: string;
    note?: string;
    expiresAt?: number;
}
export interface SplitPaymentUpdatePayload {
    kind: 'split-payment-update';
    version: 1;
    requestId: string;
    status: SplitPaymentStatus;
    statusCode: number;
    participant?: string;
    amount?: MoneyValue;
    note?: string;
    updatedAt?: number;
}
export interface PaymentReminderPayload {
    kind: 'payment-reminder';
    version: 1;
    referenceId: string;
    amount: MoneyValue;
    frequency: ReminderFrequency;
    frequencyCode: number;
    status: ReminderStatus;
    statusCode: number;
    recipient?: string;
    dueAt?: number;
    note?: string;
}
export type PaymentPayload = SplitPaymentPayload | SplitPaymentUpdatePayload | PaymentReminderPayload;
export interface PaymentBuildResult<Payload extends PaymentPayload> {
    /** The validated structured payload, exactly as carried in the content params slot. */
    payload: Payload;
    /** Interactive content carrying the payload; encodes through the tree message proto path. */
    content: ContentInput;
}
export interface SplitPaymentInput {
    requestId: string;
    total: MoneyValue;
    participants: SplitPaymentParticipant[];
    status?: SplitPaymentStatus;
    title?: string;
    note?: string;
    expiresAt?: number;
}
/** HB-982 addendum 47: split-payment participant cap, mirroring the equal-split cap — 5.000 participants built a 354 KB payload whole. */
export declare const MAX_SPLIT_PARTICIPANTS = 256;
/** Build a split-payment request: one total, split into per-participant shares that must add up to it. */
export declare const buildSplitPayment: (input: SplitPaymentInput) => PaymentBuildResult<SplitPaymentPayload>;
/** Local cap on equal-split participants (invariant A: every collection is bounded). */
export declare const MAX_EQUAL_SPLIT_PARTICIPANTS = 256;
export interface EqualSplitPaymentInput {
    requestId: string;
    total: MoneyValue;
    /** Participant identifiers only — the shares are computed, never supplied. */
    participants: string[];
    status?: SplitPaymentStatus;
    title?: string;
    note?: string;
    expiresAt?: number;
}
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
export declare const buildEqualSplitPayment: (input: EqualSplitPaymentInput) => PaymentBuildResult<SplitPaymentPayload>;
export interface SplitPaymentUpdateInput {
    requestId: string;
    status: SplitPaymentStatus;
    participant?: string;
    amount?: MoneyValue;
    note?: string;
    updatedAt?: number;
}
/** Build an update to an existing split payment (a status change, optionally one participant's share). */
export declare const buildSplitPaymentUpdate: (input: SplitPaymentUpdateInput) => PaymentBuildResult<SplitPaymentUpdatePayload>;
export interface PaymentReminderInput {
    referenceId: string;
    amount: MoneyValue;
    frequency: ReminderFrequency;
    status?: ReminderStatus;
    recipient?: string;
    dueAt?: number;
    note?: string;
}
/** Build a payment reminder for one amount on a repeating (or one-off) schedule. */
export declare const buildPaymentReminder: (input: PaymentReminderInput) => PaymentBuildResult<PaymentReminderPayload>;
/**
 * Recover and fully re-validate a payment payload from a content value
 * (typically the parsed form of a message built here). Content that is
 * not an interactive payment carrier, carries unparseable params, or
 * carries a payload that fails the builder validation is rejected
 * with a structured error — never returned half-checked.
 */
export declare const readPaymentContent: (content: unknown) => PaymentPayload;
//# sourceMappingURL=payment.d.ts.map