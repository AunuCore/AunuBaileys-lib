import { type ContentInput } from './message-proto.js';
/** Recorded guard: one button's params JSON carries at most 64 KB (UTF-8 bytes). */
export declare const MAX_NATIVE_FLOW_PARAMS_BYTES = 65536;
/** One monetary amount in the recorded review_and_pay form: a safe-integer value at a safe-integer offset. */
export interface NativeFlowAmount {
    value: number;
    offset: number;
}
export type ReviewAndPayType = 'physical' | 'digital-goods';
export interface ReviewAndPayItem {
    name?: string;
    amount: NativeFlowAmount;
}
export interface ReviewAndPayOrder {
    items: ReviewAndPayItem[];
    subtotal: NativeFlowAmount;
    tax_amount: NativeFlowAmount;
    shipping_amount: NativeFlowAmount;
    discount_amount: NativeFlowAmount;
    total_amount: NativeFlowAmount;
}
export interface ReviewAndPayPayload {
    currency: string;
    reference_id: string;
    type: ReviewAndPayType;
    order: ReviewAndPayOrder;
    payment_settings: {
        identifier: string;
    }[];
}
/**
 * Validate one parsed review_and_pay params object against every
 * recorded arithmetic rule. Returns the normalized payload (defaults
 * for the optional order amounts filled in). All sums are BigInt.
 */
export declare const validateReviewAndPayParams: (value: unknown) => ReviewAndPayPayload;
/**
 * HB-1074 recorded shape: the `bottom_sheet` object rides
 * `nativeFlowMessage.messageParamsJson` and folds every
 * button into one sheet-opening button. Its recorded keys
 * are `list_title` and `button_title` (the caller's
 * option title/text), `in_thread_buttons_limit`, and one
 * divider index per folded button. The divider key name
 * and the folded buttons' inner params are not recorded
 * beyond that phrase, so the builder carries each folded
 * button's own params object verbatim beside its
 * `divider_index` and the catalog states the bound; the
 * opener button's name is likewise unrecorded, so the
 * flow builder takes it from the caller instead of
 * inventing one.
 */
export interface BottomSheetButtonInput {
    /** The folded button's own params object, carried verbatim into the sheet. */
    params: Record<string, unknown>;
    /** Divider index recorded for this button; defaults to the button's position. */
    dividerIndex?: number;
}
export interface BottomSheetInput {
    /** Sheet list title (the recorded optionTitle). */
    listTitle: string;
    /** Opener button title (the recorded optionText). */
    buttonTitle: string;
    /** How many buttons stay in-thread before the sheet folds the rest; defaults to 0 (all folded). */
    inThreadButtonsLimit?: number;
    buttons: BottomSheetButtonInput[];
}
export interface BottomSheetParams {
    list_title: string;
    button_title: string;
    in_thread_buttons_limit: number;
    buttons: Array<Record<string, unknown>>;
}
/** Validate one parsed bottom_sheet params object against the recorded keys (HB-1074). */
export declare const validateBottomSheetParams: (value: unknown) => BottomSheetParams;
export interface BottomSheetBuildResult {
    /** Canonical messageParamsJson carrying the bottom_sheet object. */
    messageParamsJson: string;
    params: BottomSheetParams;
}
/** Build the canonical bottom_sheet messageParamsJson from typed input (HB-1074). */
export declare const buildBottomSheetParams: (input: BottomSheetInput) => BottomSheetBuildResult;
export interface BottomSheetFlowBuildResult extends BottomSheetBuildResult {
    /** The one sheet-opening button the folded buttons collapse into. */
    buttons: ValidatedNativeFlowButton[];
}
/**
 * Fold typed buttons into the one-opener bottom-sheet flow
 * (HB-1074): the opener carries the caller's recorded
 * button name (unrecorded in the ledger, so never
 * defaulted here) and empty params; every folded button
 * rides the bottom_sheet params.
 */
export declare const buildBottomSheetFlow: (input: BottomSheetInput & {
    openerButtonName: string;
}) => BottomSheetFlowBuildResult;
export interface ValidatedNativeFlowButton {
    name: string;
    /** Canonical JSON string form of the button params (object input is serialized). */
    buttonParamsJson: string;
    params: Record<string, unknown>;
}
export interface ValidatedNativeFlow {
    buttons: ValidatedNativeFlowButton[];
    messageParamsJson: string;
    messageParams: unknown;
    messageVersion: number;
    /** Wrapper field names traversed while unwrapping, outermost first. */
    wrappers: string[];
    /** The normalized payload, present exactly when the sole button is review_and_pay. */
    reviewAndPay?: ReviewAndPayPayload;
    /** The normalized bottom_sheet params, present exactly when messageParamsJson carries one (HB-1074). */
    bottomSheet?: BottomSheetParams;
}
/**
 * Relay gate for native-flow messages (D-1483-B): unwrap the recorded
 * ephemeral / view-once / document-with-caption wrappers with a
 * circular guard, locate the flow, and run the full validation list.
 * Returns the validated, normalized flow; anything malformed is a
 * structured rejection — a half-valid message is never relayed.
 */
export declare const prepareNativeFlowMessageForRelay: (input: unknown) => ValidatedNativeFlow;
/** Minimal send port: anything that can deliver one content value to one chat. */
export interface NativeFlowSender {
    send: (chatJid: string, content: ContentInput) => Promise<unknown>;
}
export interface ReviewAndPayInput {
    currency: string;
    referenceId: string;
    type: ReviewAndPayType;
    items: ReviewAndPayItem[];
    taxAmount?: NativeFlowAmount;
    shippingAmount?: NativeFlowAmount;
    discountAmount?: NativeFlowAmount;
    paymentSettings: {
        identifier: string;
    } | {
        identifier: string;
    }[];
    title?: string;
    bodyText?: string;
    footerText?: string;
    messageParamsJson?: string | Record<string, unknown>;
}
export interface ReviewAndPayBuildResult {
    payload: ReviewAndPayPayload;
    /** The single button's params JSON, exactly as carried on the wire shape. */
    paramsJson: string;
    content: ContentInput;
    protoBytes: Uint8Array;
}
/**
 * Build a review_and_pay native-flow message (D-1481-I). Subtotal and
 * total are computed here with BigInt arithmetic, so a built message
 * satisfies the relay arithmetic by construction; the built flow is
 * then run through the same relay validator the receive path uses.
 * UI-only: the result is a payment-request payload, never a charge.
 */
export declare const buildReviewAndPayMessage: (input: ReviewAndPayInput) => ReviewAndPayBuildResult;
/** Build and deliver a review_and_pay message through an injected sender port. */
export declare const sendReviewAndPay: (sender: NativeFlowSender, chatJid: string, input: ReviewAndPayInput) => Promise<unknown>;
/** True when the content is a legacy shape the send path converts to a native-flow card. */
export declare const isLegacyInteractiveContent: (content: ContentInput) => boolean;
/** Button names this tree already carried before the farm deltas. */
export declare const NATIVE_FLOW_BASE_BUTTON_NAMES: readonly string[];
/** D-1710-B: 11 additional native-flow button variants. */
export declare const NATIVE_FLOW_D1710B_BUTTON_NAMES: readonly string[];
/** D-1767-D: names beyond the base set and D-1710-B (the donor listed 13; 11 overlapped). */
export declare const NATIVE_FLOW_D1767D_BUTTON_NAMES: readonly string[];
/** D-1767-D addendum 1: 17 further registry names from the second donor. */
export declare const NATIVE_FLOW_D1767D_ADD1_BUTTON_NAMES: readonly string[];
export declare const NATIVE_FLOW_BUTTON_NAMES: ReadonlySet<string>;
export declare const WEB_SUPPORTED_INTERACTIVE_FLOWS: ReadonlySet<string>;
/** Recorded button-name → flow-name mappings (D-1767-D addendum 1, donor registry examples). */
export declare const NATIVE_FLOW_BUTTON_TO_FLOW: ReadonlyMap<string, string>;
export declare const NATIVE_FLOW_BUTTON_LIMITS: Readonly<{
    quickReply: 10;
    other: 3;
}>;
export interface NativeFlowButtonCheck {
    /** Every button name, in order. */
    names: string[];
    /** Names outside the web-supported set (Android-only rendering), in order of first appearance. */
    androidOnlyNames: string[];
}
/**
 * Validate a native-flow button list against the recorded vocabulary
 * (D-1710-B / D-1767-D + addendum 1): every name must be in the
 * registry, the per-name limits hold, and quick_reply buttons are
 * never mixed with another button kind. Returns the checked names
 * plus the Android-only subset; malformed input is a structured
 * 'content/*' rejection.
 */
export declare const checkNativeFlowButtons: (buttons: unknown) => NativeFlowButtonCheck;
/**
 * Convert a legacy buttons/list content value to the equivalent
 * native-flow interactive card. Any other kind passes through
 * unchanged (the same reference), so the send path can call this
 * unconditionally on the content it is about to build.
 */
export declare const convertLegacyInteractive: (content: ContentInput) => ContentInput;
//# sourceMappingURL=native-flow.d.ts.map