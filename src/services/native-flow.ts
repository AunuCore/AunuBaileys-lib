// Native Flow review_and_pay variant + relay validator
// (spec/catalog-fragments/p2-nativeflow.md, entry A; D-1481-I +
// D-1483-B).
//
// The generic native-flow shape already lives in the catalog as the
// interactive card (message field 45) and is encoded by the ONE shared
// encoder in message-proto.ts. This module adds, from recorded facts
// only:
// - a builder for the named `review_and_pay` button variant — a
//   payment-request UI payload only; nothing here charges, settles or
//   contacts a payment gateway, and
// - the relay-side validator: unwrap the recorded wrapper shapes with
//   a circular guard, then enforce the recorded button / params /
//   review_and_pay arithmetic rules before a native-flow message may
//   be relayed. Generate and relay share the same validation
//   functions, so the two paths cannot diverge (invariant D).
//
// Money arithmetic is BigInt throughout; amounts crossing the
// boundary must be safe integers, so a sum can never silently lose
// precision. Every malformed input is rejected with a structured
// KernelError whose code starts with 'content/'. No module state.

import { classifyAddress } from '../identity/identity.js'
import { parseJid } from '../kernel/codec/jid.js'
import { KernelError, safeErrorMessage } from '../kernel/errors.js'
import { adoptThenable } from '../kernel/thenable.js'
import { snapshotPlainValue } from './content.js'
import { parseInteropJid } from './interop.js'
import {
	buildMessageProto,
	contentKindOf,
	type ButtonsInput,
	type ContentInput,
	type InteractiveButtonInput,
	type InteractiveInput,
	type ListInput
} from './message-proto.js'

// ---- errors, bounds -------------------------------------------------------------

const fail = (code: string, message: string, context?: Record<string, unknown>): never => {
	throw new KernelError(`content/${code}`, message, context)
}

/**
 * HB-953 addendum 3: a send target in a known chat domain with a digit user part (see message-builder's reqJid).
 * HB-858 addendum 14: the binding is the send path's own
 * (isDigitChatAddress in messages.ts), segment cap and
 * interop form included — a review-and-pay card to an
 * interop peer the service delivers to used to refuse
 * here, and a 40-digit ghost user part used to pass.
 */
const isCappedDigitSegment = (segment: string): boolean =>
	/^\d+$/.test(segment) && /^(?:0|[1-9][0-9]{0,31})$/.test(segment.replace(/^0+(?=\d)/, ''))

/**
 * HB-858 addendum 24 (fix1292): user "0" is no account —
 * the send path's binding took the non-zero segment
 * (HB-688 addendum 4) while this copy stayed capped, so
 * a ghost target passed this gate.
 */
const isNonZeroDigitSegment = (segment: string): boolean =>
	isCappedDigitSegment(segment) && segment.replace(/^0+(?=\d)/, '') !== '0'

const isDigitChatTarget = (value: string): boolean => {
	const interop = parseInteropJid(value)
	if (interop !== undefined) {
		// fix2065 (HB-858 addendum 33): the interop arm binds
		// its servers and keyable device like the send path
		// (fix1773) — a payment card to a ghost/newsletter
		// domain or an unkeyable device reached the sender
		// port verbatim.
		return (
			isNonZeroDigitSegment(interop.user) &&
			(interop.device === undefined || interop.device <= 255) &&
			(interop.server === 'interop' ||
				interop.server === 's.whatsapp.net' ||
				interop.server === 'hosted' ||
				interop.server === 'lid' ||
				interop.server === 'hosted.lid')
		)
	}

	const kind = classifyAddress(value)
	const parsed = parseJid(value)
	if (parsed === undefined) {
		return false
	}

	switch (kind) {
		case 'user-pn':
		case 'user-lid':
			// fix1292: the device arms join the segment
			// verdict (the send path's addendum 19/22
			// verdicts) — an unkeyable suffix, or any
			// suffix on a channel or group address,
			// names no target a frame may address.
			return isNonZeroDigitSegment(parsed.user) && (parsed.device === undefined || parsed.device <= 255)
		case 'newsletter':
			return isNonZeroDigitSegment(parsed.user) && (parsed.device === undefined || parsed.device === 0)
		case 'group': {
			const segments = parsed.user.split('-')
			return segments.length <= 2 && segments.every(isNonZeroDigitSegment) && (parsed.device === undefined || parsed.device === 0)
		}

		default:
			return false
	}
}

/** Recorded guard: one button's params JSON carries at most 64 KB (UTF-8 bytes). */
export const MAX_NATIVE_FLOW_PARAMS_BYTES = 65536

/** Wrapper unwrapping bound, aligned with the tree's media classifier. */
const MAX_UNWRAP_DEPTH = 16

// HB-982 addendum 5: collection caps aligned with the sibling
// checkNativeFlowButtons bound (256) and the rich-submessage
// bound (64); snapshots stop at cap+1 reads.
const MAX_FLOW_BUTTONS = 256
const MAX_REVIEW_PAY_ITEMS = 256
const MAX_PAYMENT_SETTINGS = 64

const boundedSnapshot = (value: unknown[], cap: number, code: string, what: string): unknown[] => {
	const snapshot: unknown[] = []
	for (const entry of value) {
		snapshot.push(entry)
		if (snapshot.length > cap) {
			fail(code, `${what} carries at most ${cap} entries`, { what })
		}
	}

	return snapshot
}

const REVIEW_AND_PAY = 'review_and_pay'

const WRAPPER_KEYS = [
	'ephemeralMessage',
	'viewOnceMessage',
	'viewOnceMessageV2',
	'viewOnceMessageV2Extension',
	'documentWithCaptionMessage'
] as const

// HB-1004 addendum 243: Array.isArray itself throws on a
// revoked proxy; the shape probes are guarded so a revoked
// host value takes the site's structured refusal instead
// of a raw TypeError.
const isArrayValue = (value: unknown): value is unknown[] => {
	try {
		return Array.isArray(value)
	} catch {
		return false
	}
}

// A primitive or array ack is the same definitive refusal
// false/null already were; only a void or plain-object ack
// is lawful at the judged sites below.
const isRefusedAck = (ack: unknown): boolean => {
	if (ack === undefined) {
		return false
	}

	if (ack === null || typeof ack !== 'object') {
		return true
	}

	try {
		if (Array.isArray(ack)) {
			return true
		}

		// fix2098 (HB-676 addendum 241): a record carrying the
		// definitive not-delivered fields — acknowledged
		// false, or a non-empty error — is the same refusal
		// false/null already were. Only those fields judge;
		// a throwing accessor is a refusal.
		const record = ack as { acknowledged?: unknown; error?: unknown }
		if (record.acknowledged === false) {
			return true
		}

		const error = record.error
		return error !== undefined && error !== null && error !== '' && error !== false
	} catch {
		return true
	}
}

// fix2370-fix2372 (HB-975 addenda 114-115, HB-1074
// addendum 1): the same definitive-field judgement over
// lawful material — a params record, an array, an entry or
// a params object carrying acknowledged false or a
// non-empty error states its own failure, so the material
// beside it must not validate, build or relay. Unlike the
// ack judgement above, an array is lawful material here,
// so only the fields judge; the empty domain and the
// throwing-accessor refusal mirror isRefusedAck exactly.
// fix2436 (HB-975 addendum 121): a callable carrier (a
// sender's send slot) is judged like any other material.
const hasDefinitiveFailureFields = (value: unknown): boolean => {
	if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
		return false
	}

	try {
		const record = value as { acknowledged?: unknown; error?: unknown }
		if (record.acknowledged === false) {
			return true
		}

		const error = record.error
		return error !== undefined && error !== null && error !== '' && error !== false
	} catch {
		return true
	}
}

// HB-1004 addendum 243: the record probe runs Array.isArray
// directly inside its own guard — routing through the
// false-on-throw array probe answered TRUE for a revoked
// proxy, and the first property read after the probe threw
// raw.
const isRecord = (value: unknown): value is Record<string, unknown> => {
	try {
		return typeof value === 'object' && value !== null && !Array.isArray(value)
	} catch {
		return false
	}
}

// HB-1004 addendum 245: instanceof on a revoked thrown
// value throws afresh inside the catch that exists to
// produce the structured verdict.
const isKernelErrorValue = (error: unknown): error is KernelError => {
	try {
		return error instanceof KernelError
	} catch {
		return false
	}
}

// HB-1004 addendum 246: a revoked callable passes typeof;
// the sender verdict probes liveness so a dead sender
// takes the structured no-sender refusal at the gate.
const isLiveFunction = (value: unknown): value is (...args: never[]) => unknown => {
	try {
		return typeof value === 'function' && Object.getPrototypeOf(value) !== undefined
	} catch {
		return false
	}
}

const reqRecord = (value: unknown, code: string, what: string): Record<string, unknown> => {
	if (!isRecord(value)) {
		fail(code, `${what} must be an object`, { what })
	}

	return value as Record<string, unknown>
}

const reqText = (value: unknown, code: string, what: string): string => {
	// HB-1018 addendum 11: a whitespace-only label/display text
	// is as empty as '' — the length-only guard let ' ' through
	// as a name/title/body. Internal spaces stay legitimate.
	if (typeof value !== 'string' || value.trim().length === 0) {
		fail(code, `${what} must be a non-empty string`, { what })
	}

	return value as string
}

/** HB-1018 addendum 11: identifier-shaped values (reference, payment identifier, button name) carry no whitespace at all — 'a b' is not an identifier. */
const reqIdText = (value: unknown, code: string, what: string): string => {
	const text = reqText(value, code, what)
	if (/[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(text)) {
		fail(code, `${what} must not contain whitespace`, { what })
	}

	return text
}

const byteLength = (text: string): number => new TextEncoder().encode(text).length

// ---- amounts -----------------------------------------------------------------------

/** One monetary amount in the recorded review_and_pay form: a safe-integer value at a safe-integer offset. */
export interface NativeFlowAmount {
	value: number
	offset: number
}

const readAmount = (value: unknown, what: string): { amount: NativeFlowAmount; big: bigint } => {
	if (hasDefinitiveFailureFields(value)) {
		fail('review-pay-invalid-amount', `${what} carrying definitive failure fields cannot be used`, { what })
	}

	const record = reqRecord(value, 'review-pay-invalid-amount', what)
	const rawValue = record['value']
	const rawOffset = record['offset']
	if (typeof rawValue !== 'number' || !Number.isSafeInteger(rawValue)) {
		fail('review-pay-invalid-amount', `${what}.value must be a safe integer`, { what })
	}

	if (typeof rawOffset !== 'number' || !Number.isSafeInteger(rawOffset)) {
		fail('review-pay-invalid-amount', `${what}.offset must be a safe integer`, { what })
	}

	return { amount: { value: rawValue as number, offset: rawOffset as number }, big: BigInt(rawValue as number) }
}

const amountFromBig = (big: bigint, offset: number, what: string): NativeFlowAmount => {
	if (big > BigInt(Number.MAX_SAFE_INTEGER) || big < BigInt(Number.MIN_SAFE_INTEGER)) {
		fail('review-pay-invalid-amount', `${what} exceeds the safe-integer range`, { what })
	}

	return { value: Number(big), offset }
}

// ---- review_and_pay payload -------------------------------------------------------------

export type ReviewAndPayType = 'physical' | 'digital-goods'

export interface ReviewAndPayItem {
	name?: string
	amount: NativeFlowAmount
}

export interface ReviewAndPayOrder {
	items: ReviewAndPayItem[]
	subtotal: NativeFlowAmount
	tax_amount: NativeFlowAmount
	shipping_amount: NativeFlowAmount
	discount_amount: NativeFlowAmount
	total_amount: NativeFlowAmount
}

export interface ReviewAndPayPayload {
	currency: string
	reference_id: string
	type: ReviewAndPayType
	order: ReviewAndPayOrder
	payment_settings: { identifier: string }[]
}

/** Placeholder identifiers recorded as forbidden in the fragment's v3 guard set. */
const PLACEHOLDER_IDENTIFIERS: ReadonlySet<string> = new Set([
	'placeholder',
	'example',
	'test',
	'changeme',
	'your-identifier',
	'your_identifier',
	'merchant-id',
	'xxx'
])

const checkIdentifier = (value: unknown, what: string): string => {
	// HB-1018 addendum 11: the trim below only fed the
	// placeholder comparison — the raw ' ' / 'a b' value itself
	// passed. The identifier itself must be whitespace-free.
	const identifier = reqIdText(value, 'review-pay-invalid-payment-settings', what)
	const normalized = identifier.trim().toLowerCase()
	if (PLACEHOLDER_IDENTIFIERS.has(normalized) || normalized.includes('placeholder')) {
		fail('review-pay-placeholder-identifier', `${what} must be a real payment identifier, not a placeholder`, { what })
	}

	return identifier
}

const readPaymentSettings = (value: unknown): { identifier: string }[] => {
	if (hasDefinitiveFailureFields(value)) {
		fail('review-pay-invalid-payment-settings', 'payment_settings carrying definitive failure fields cannot be used')
	}

	if (isRecord(value)) {
		return [{ identifier: checkIdentifier((value as Record<string, unknown>)['identifier'], 'payment_settings.identifier') }]
	}

	if (isArrayValue(value) && value.length > 0) {
		return boundedSnapshot(value as unknown[], MAX_PAYMENT_SETTINGS, 'review-pay-invalid-payment-settings', 'payment_settings').map((entry, index) => {
			if (hasDefinitiveFailureFields(entry)) {
				fail('review-pay-invalid-payment-settings', `payment_settings[${index}] carrying definitive failure fields cannot be used`, { index })
			}

			const record = reqRecord(entry, 'review-pay-invalid-payment-settings', `payment_settings[${index}]`)
			return { identifier: checkIdentifier(record['identifier'], `payment_settings[${index}].identifier`) }
		})
	}

	return fail('review-pay-invalid-payment-settings', 'payment_settings must be an object or a non-empty array of objects with an identifier')
}

/**
 * Validate one parsed review_and_pay params object against every
 * recorded arithmetic rule. Returns the normalized payload (defaults
 * for the optional order amounts filled in). All sums are BigInt.
 */
export const validateReviewAndPayParams = (value: unknown): ReviewAndPayPayload => {
	// fix2370: definitive params take the
	// review-pay-invalid-currency verdict an error-only
	// params record already earns.
	if (hasDefinitiveFailureFields(value)) {
		fail('review-pay-invalid-currency', 'review_and_pay params carrying definitive failure fields cannot be used', {})
	}

	const record = reqRecord(value, 'review-pay-invalid-payload', 'review_and_pay params')
	const currency = record['currency']
	if (typeof currency !== 'string' || !/^[A-Za-z]{3}$/.test(currency)) {
		fail('review-pay-invalid-currency', 'review_and_pay currency must be a three-letter code', { currency: String(currency) })
	}

	const referenceId = reqIdText(record['reference_id'], 'review-pay-missing-reference', 'review_and_pay reference_id')
	const type = record['type']
	if (type !== 'physical' && type !== 'digital-goods') {
		fail('review-pay-invalid-type', 'review_and_pay type must be "physical" or "digital-goods"', { type: String(type) })
	}

	if (hasDefinitiveFailureFields(record['order'])) {
		fail('review-pay-invalid-order', 'review_and_pay order carrying definitive failure fields cannot be used')
	}

	const order = reqRecord(record['order'], 'review-pay-invalid-order', 'review_and_pay order')
	const itemsRaw = order['items']
	if (hasDefinitiveFailureFields(itemsRaw)) {
		fail('review-pay-invalid-order', 'review_and_pay order.items carrying definitive failure fields cannot be used')
	}

	if (!isArrayValue(itemsRaw) || itemsRaw.length === 0) {
		fail('review-pay-invalid-order', 'review_and_pay order.items must be a non-empty array')
	}

	let uniformOffset: number | undefined
	const checkOffset = (offset: number, what: string): void => {
		if (uniformOffset === undefined) {
			uniformOffset = offset
			return
		}

		if (offset !== uniformOffset) {
			fail('review-pay-offset-mismatch', `every review_and_pay amount must share one offset; ${what} has ${offset}, expected ${uniformOffset}`, {
				what
			})
		}
	}

	let itemSum = 0n
	const items: ReviewAndPayItem[] = boundedSnapshot(itemsRaw as unknown[], MAX_REVIEW_PAY_ITEMS, 'review-pay-invalid-order', 'order.items').map((entry, index) => {
		if (hasDefinitiveFailureFields(entry)) {
			fail('review-pay-invalid-order', `order.items[${index}] carrying definitive failure fields cannot be used`, { index })
		}

		const itemRecord = reqRecord(entry, 'review-pay-invalid-order', `order.items[${index}]`)
		const { amount, big } = readAmount(itemRecord['amount'], `order.items[${index}].amount`)
		checkOffset(amount.offset, `order.items[${index}].amount`)
		itemSum += big
		const name = itemRecord['name']
		if (name !== undefined) {
			return { name: reqText(name, 'review-pay-invalid-order', `order.items[${index}].name`), amount }
		}

		return { amount }
	})
	const offset = uniformOffset as number

	const subtotal = readAmount(order['subtotal'], 'order.subtotal')
	checkOffset(subtotal.amount.offset, 'order.subtotal')
	if (subtotal.big !== itemSum) {
		fail('review-pay-subtotal-mismatch', `review_and_pay subtotal ${subtotal.big} must equal the item sum ${itemSum}`, {
			subtotal: String(subtotal.big),
			itemSum: String(itemSum)
		})
	}

	const optionalAmount = (key: string): { amount: NativeFlowAmount; big: bigint } => {
		if (order[key] === undefined) {
			return { amount: { value: 0, offset }, big: 0n }
		}

		const parsed = readAmount(order[key], `order.${key}`)
		checkOffset(parsed.amount.offset, `order.${key}`)
		return parsed
	}

	const tax = optionalAmount('tax_amount')
	const shipping = optionalAmount('shipping_amount')
	const discount = optionalAmount('discount_amount')
	const totalRaw = order['total_amount'] ?? record['total_amount']
	if (totalRaw === undefined) {
		fail('review-pay-invalid-order', 'review_and_pay total_amount is required (order.total_amount)')
	}

	const total = readAmount(totalRaw, 'order.total_amount')
	checkOffset(total.amount.offset, 'order.total_amount')
	const expectedTotal = subtotal.big + tax.big + shipping.big - discount.big
	if (total.big !== expectedTotal) {
		fail(
			'review-pay-total-mismatch',
			`review_and_pay total_amount ${total.big} must equal subtotal + tax + shipping - discount (${expectedTotal})`,
			{ total: String(total.big), expected: String(expectedTotal) }
		)
	}

	return {
		currency: currency as string,
		reference_id: referenceId,
		type: type as ReviewAndPayType,
		order: {
			items,
			subtotal: subtotal.amount,
			tax_amount: tax.amount,
			shipping_amount: shipping.amount,
			discount_amount: discount.amount,
			total_amount: total.amount
		},
		payment_settings: readPaymentSettings(record['payment_settings'])
	}
}

// ---- bottom_sheet params (HB-1074) ----------------------------------------------------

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
	params: Record<string, unknown>
	/** Divider index recorded for this button; defaults to the button's position. */
	dividerIndex?: number
}

export interface BottomSheetInput {
	/** Sheet list title (the recorded optionTitle). */
	listTitle: string
	/** Opener button title (the recorded optionText). */
	buttonTitle: string
	/** How many buttons stay in-thread before the sheet folds the rest; defaults to 0 (all folded). */
	inThreadButtonsLimit?: number
	buttons: BottomSheetButtonInput[]
}

export interface BottomSheetParams {
	list_title: string
	button_title: string
	in_thread_buttons_limit: number
	buttons: Array<Record<string, unknown>>
}

const MAX_BOTTOM_SHEET_TITLE_CHARS = 256

const validateBottomSheetButtons = (value: unknown, what: string): Array<Record<string, unknown>> => {
	if (hasDefinitiveFailureFields(value)) {
		fail('bottom-sheet-invalid', `${what} carrying definitive failure fields cannot be used`, { what })
	}

	if (!isArrayValue(value) || value.length === 0) {
		fail('bottom-sheet-invalid', `${what} must be a non-empty array of folded buttons`, { what })
	}

	const buttons: Array<Record<string, unknown>> = []
	const dividers = new Set<number>()
	const snapshot = boundedSnapshot(value as unknown[], MAX_FLOW_BUTTONS, 'bottom-sheet-invalid', what)
	for (let index = 0; index < snapshot.length; index += 1) {
		if (hasDefinitiveFailureFields(snapshot[index])) {
			fail('bottom-sheet-invalid', `${what}[${index}] carrying definitive failure fields cannot be used`, { what, index })
		}

		const entry = reqRecord(snapshot[index], 'bottom-sheet-invalid', `${what}[${index}]`)
		const divider = entry['divider_index']
		if (typeof divider !== 'number' || !Number.isSafeInteger(divider) || divider < 0) {
			fail('bottom-sheet-invalid', `${what}[${index}].divider_index must be a non-negative safe integer`, { what, index })
		}

		if (dividers.has(divider as number)) {
			fail('bottom-sheet-invalid', `${what} carries divider_index ${divider} more than once`, { what, index })
		}

		dividers.add(divider as number)
		buttons.push(entry)
	}

	return buttons
}

/** Validate one parsed bottom_sheet params object against the recorded keys (HB-1074). */
export const validateBottomSheetParams = (value: unknown): BottomSheetParams => {
	if (hasDefinitiveFailureFields(value)) {
		fail('bottom-sheet-invalid', 'bottom_sheet params carrying definitive failure fields cannot be used')
	}

	const record = reqRecord(value, 'bottom-sheet-invalid', 'bottom_sheet params')
	const listTitle = reqText(record['list_title'], 'bottom-sheet-invalid', 'bottom_sheet.list_title')
	const buttonTitle = reqText(record['button_title'], 'bottom-sheet-invalid', 'bottom_sheet.button_title')
	if (listTitle.length > MAX_BOTTOM_SHEET_TITLE_CHARS || buttonTitle.length > MAX_BOTTOM_SHEET_TITLE_CHARS) {
		fail('bottom-sheet-invalid', 'bottom_sheet titles exceed the title cap')
	}

	const buttons = validateBottomSheetButtons(record['buttons'], 'bottom_sheet.buttons')
	const limit = record['in_thread_buttons_limit']
	if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 0 || limit > buttons.length) {
		fail('bottom-sheet-invalid', 'bottom_sheet.in_thread_buttons_limit must be a safe integer within the folded button count')
	}

	return {
		list_title: listTitle,
		button_title: buttonTitle,
		in_thread_buttons_limit: limit as number,
		buttons
	}
}

export interface BottomSheetBuildResult {
	/** Canonical messageParamsJson carrying the bottom_sheet object. */
	messageParamsJson: string
	params: BottomSheetParams
}

/** Build the canonical bottom_sheet messageParamsJson from typed input (HB-1074). */
export const buildBottomSheetParams = (input: BottomSheetInput): BottomSheetBuildResult => {
	if (hasDefinitiveFailureFields(input)) {
		fail('bottom-sheet-invalid', 'bottom_sheet input carrying definitive failure fields cannot be used')
	}

	const record = reqRecord(input, 'bottom-sheet-invalid', 'bottom_sheet input')
	const listTitle = reqText(record['listTitle'], 'bottom-sheet-invalid', 'bottom_sheet.listTitle')
	const buttonTitle = reqText(record['buttonTitle'], 'bottom-sheet-invalid', 'bottom_sheet.buttonTitle')
	if (listTitle.length > MAX_BOTTOM_SHEET_TITLE_CHARS || buttonTitle.length > MAX_BOTTOM_SHEET_TITLE_CHARS) {
		fail('bottom-sheet-invalid', 'bottom_sheet titles exceed the title cap')
	}

	const rawButtons = record['buttons']
	if (hasDefinitiveFailureFields(rawButtons)) {
		fail('bottom-sheet-invalid', 'bottom_sheet.buttons carrying definitive failure fields cannot be used')
	}

	if (!isArrayValue(rawButtons) || rawButtons.length === 0) {
		fail('bottom-sheet-invalid', 'a bottom_sheet needs at least one folded button')
	}

	const snapshot = boundedSnapshot(rawButtons as unknown[], MAX_FLOW_BUTTONS, 'bottom-sheet-invalid', 'bottom_sheet.buttons')
	const buttons: Array<Record<string, unknown>> = []
	for (let index = 0; index < snapshot.length; index += 1) {
		if (hasDefinitiveFailureFields(snapshot[index])) {
			fail('bottom-sheet-invalid', `bottom_sheet.buttons[${index}] carrying definitive failure fields cannot be used`, { index })
		}

		const entry = reqRecord(snapshot[index], 'bottom-sheet-invalid', `bottom_sheet.buttons[${index}]`)
		if (hasDefinitiveFailureFields(entry['params'])) {
			fail('bottom-sheet-invalid', `bottom_sheet.buttons[${index}].params carrying definitive failure fields cannot be used`, { index })
		}

		const params = reqRecord(entry['params'], 'bottom-sheet-invalid', `bottom_sheet.buttons[${index}].params`)
		const divider = entry['dividerIndex']
		if (divider !== undefined && (typeof divider !== 'number' || !Number.isSafeInteger(divider) || divider < 0)) {
			fail('bottom-sheet-invalid', `bottom_sheet.buttons[${index}].dividerIndex must be a non-negative safe integer when supplied`, { index })
		}

		buttons.push({ ...params, divider_index: divider === undefined ? index : (divider as number) })
	}

	const limit = record['inThreadButtonsLimit']
	if (limit !== undefined && (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 0 || limit > buttons.length)) {
		fail('bottom-sheet-invalid', 'bottom_sheet.inThreadButtonsLimit must be a safe integer within the folded button count')
	}

	const params = validateBottomSheetParams({
		list_title: listTitle,
		button_title: buttonTitle,
		in_thread_buttons_limit: limit === undefined ? 0 : limit,
		buttons
	})
	const messageParamsJson = stringifyParams({ bottom_sheet: params }, 'bottom_sheet messageParamsJson')
	if (byteLength(messageParamsJson) > MAX_NATIVE_FLOW_PARAMS_BYTES) {
		fail('native-flow-params-too-large', 'bottom_sheet messageParamsJson exceeds the 64 KB params guard', {
			bytes: byteLength(messageParamsJson)
		})
	}

	return { messageParamsJson, params }
}

export interface BottomSheetFlowBuildResult extends BottomSheetBuildResult {
	/** The one sheet-opening button the folded buttons collapse into. */
	buttons: ValidatedNativeFlowButton[]
}

/**
 * Fold typed buttons into the one-opener bottom-sheet flow
 * (HB-1074): the opener carries the caller's recorded
 * button name (unrecorded in the ledger, so never
 * defaulted here) and empty params; every folded button
 * rides the bottom_sheet params.
 */
export const buildBottomSheetFlow = (input: BottomSheetInput & { openerButtonName: string }): BottomSheetFlowBuildResult => {
	const record = reqRecord(input, 'bottom-sheet-invalid', 'bottom_sheet flow input')
	const openerButtonName = reqIdText(record['openerButtonName'], 'bottom-sheet-invalid', 'bottom_sheet.openerButtonName')
	const built = buildBottomSheetParams(input)
	return {
		...built,
		buttons: [{ name: openerButtonName, buttonParamsJson: '{}', params: {} }]
	}
}

// ---- generic native-flow validation ---------------------------------------------------------

export interface ValidatedNativeFlowButton {
	name: string
	/** Canonical JSON string form of the button params (object input is serialized). */
	buttonParamsJson: string
	params: Record<string, unknown>
}

export interface ValidatedNativeFlow {
	buttons: ValidatedNativeFlowButton[]
	messageParamsJson: string
	messageParams: unknown
	messageVersion: number
	/** Wrapper field names traversed while unwrapping, outermost first. */
	wrappers: string[]
	/** The normalized payload, present exactly when the sole button is review_and_pay. */
	reviewAndPay?: ReviewAndPayPayload
	/** The normalized bottom_sheet params, present exactly when messageParamsJson carries one (HB-1074). */
	bottomSheet?: BottomSheetParams
}

const stringifyParams = (value: unknown, what: string): string => {
	// HB-975 addendum 3: a circular or BigInt-bearing params
	// object threw a raw TypeError out of JSON.stringify, against
	// this module's structured-error contract.
	try {
		const json = JSON.stringify(value) as string | undefined
		if (typeof json !== 'string') {
			// A toJSON returning undefined stringifies to no text
			// at all; downstream byte-length/parse would throw raw.
			return fail('native-flow-invalid-button-params', `${what} is not JSON-serializable`, { what })
		}

		return json
	} catch (err) {
		if (isKernelErrorValue(err)) {
			throw err
		}

		return fail('native-flow-invalid-button-params', `${what} is not JSON-serializable`, { what })
	}
}

const parseJsonObjectParam = (value: unknown, what: string): { json: string; parsed: Record<string, unknown> } => {
	let json: string
	if (typeof value === 'string') {
		json = value
	} else if (isRecord(value)) {
		// fix2372: definitive button params must not serialize
		// into buttonParamsJson as if they were lawful params.
		if (hasDefinitiveFailureFields(value)) {
			return fail('native-flow-invalid-button-params', `${what} carrying definitive failure fields cannot be used`, { what })
		}

		json = stringifyParams(value, what)
	} else {
		return fail('native-flow-invalid-button-params', `${what} must be a JSON string or an object`, { what })
	}

	if (byteLength(json as string) > MAX_NATIVE_FLOW_PARAMS_BYTES) {
		fail('native-flow-params-too-large', `${what} exceeds the 64 KB params guard`, { what, bytes: byteLength(json as string) })
	}

	let parsed: unknown
	try {
		parsed = JSON.parse(json as string)
	} catch {
		return fail('native-flow-invalid-button-params', `${what} is not valid JSON`, { what })
	}

	if (!isRecord(parsed)) {
		return fail('native-flow-invalid-button-params', `${what} must encode a JSON object`, { what })
	}

	return { json: json as string, parsed: parsed as Record<string, unknown> }
}

const validateFlow = (flow: Record<string, unknown>, wrappers: string[]): ValidatedNativeFlow => {
	if (hasDefinitiveFailureFields(flow)) {
		fail('native-flow-not-found', 'a native-flow message carrying definitive failure fields cannot be relayed')
	}

	const buttonsRaw = flow['buttons']
	if (hasDefinitiveFailureFields(buttonsRaw)) {
		fail('native-flow-buttons-empty', 'a native-flow buttons array carrying definitive failure fields cannot be relayed')
	}

	if (!isArrayValue(buttonsRaw) || buttonsRaw.length === 0) {
		fail('native-flow-buttons-empty', 'a native-flow message must carry a non-empty buttons array')
	}

	let messageParamsJson = '{}'
	let messageParams: unknown = {}
	const rawParams = flow['messageParamsJson']
	if (typeof rawParams === 'string') {
		// HB-975 addendum 3: the message-level params carried no
		// byte cap while button params are capped at 64 KB — a
		// 200 KB messageParamsJson sailed through the relay gate.
		if (byteLength(rawParams) > MAX_NATIVE_FLOW_PARAMS_BYTES) {
			fail('native-flow-params-too-large', 'messageParamsJson exceeds the 64 KB params guard', {
				bytes: byteLength(rawParams)
			})
		}

		try {
			messageParams = JSON.parse(rawParams)
		} catch {
			fail('native-flow-invalid-message-params', 'messageParamsJson must be valid JSON')
		}

		messageParamsJson = rawParams
	} else if (isRecord(rawParams)) {
		if (hasDefinitiveFailureFields(rawParams)) {
			fail('native-flow-invalid-message-params', 'messageParamsJson carrying definitive failure fields cannot be relayed')
		}

		messageParamsJson = stringifyParams(rawParams, 'messageParamsJson')
		if (byteLength(messageParamsJson) > MAX_NATIVE_FLOW_PARAMS_BYTES) {
			fail('native-flow-params-too-large', 'messageParamsJson exceeds the 64 KB params guard', {
				bytes: byteLength(messageParamsJson)
			})
		}

		messageParams = JSON.parse(messageParamsJson) as unknown
	} else if (rawParams !== undefined) {
		fail('native-flow-invalid-message-params', 'messageParamsJson must be a JSON string when present')
	}

	let messageVersion = 1
	const rawVersion = flow['messageVersion']
	if (rawVersion !== undefined) {
		if (typeof rawVersion !== 'number' || !Number.isSafeInteger(rawVersion) || rawVersion < 1) {
			fail('native-flow-invalid-version', 'messageVersion must be a positive safe integer when present')
		}

		messageVersion = rawVersion as number
	}

	const buttons: ValidatedNativeFlowButton[] = boundedSnapshot(buttonsRaw as unknown[], MAX_FLOW_BUTTONS, 'native-flow-invalid-button', 'buttons').map((entry, index) => {
		if (hasDefinitiveFailureFields(entry)) {
			fail('native-flow-invalid-button', `buttons[${index}] carrying definitive failure fields cannot be relayed`, { index })
		}

		const button = reqRecord(entry, 'native-flow-invalid-button', `buttons[${index}]`)
		const name = reqIdText(button['name'], 'native-flow-invalid-button', `buttons[${index}].name`)
		const rawButtonParams = button['buttonParamsJson'] ?? button['paramsJson']
		if (rawButtonParams === undefined) {
			fail('native-flow-invalid-button-params', `buttons[${index}].buttonParamsJson is required`, { index })
		}

		const { json, parsed } = parseJsonObjectParam(rawButtonParams, `buttons[${index}].buttonParamsJson`)
		return { name, buttonParamsJson: json, params: parsed }
	})

	const result: ValidatedNativeFlow = { buttons, messageParamsJson, messageParams, messageVersion, wrappers }
	// HB-1074: a bottom_sheet in the message params takes
	// the typed verdict on the relay path too — a malformed
	// sheet (missing titles, a limit past the folded count,
	// a duplicated divider) refuses here instead of
	// relaying as free-form JSON nobody validated.
	if (isRecord(messageParams) && (messageParams as Record<string, unknown>)['bottom_sheet'] !== undefined) {
		result.bottomSheet = validateBottomSheetParams((messageParams as Record<string, unknown>)['bottom_sheet'])
	}

	const reviewButton = buttons.find((button) => button.name === REVIEW_AND_PAY)
	if (reviewButton !== undefined) {
		if (buttons.length !== 1) {
			fail('review-pay-not-sole-button', 'review_and_pay must be the sole button of its native-flow message', {
				buttons: buttons.length
			})
		}

		result.reviewAndPay = validateReviewAndPayParams(reviewButton.params)
	}

	return result
}

const flowOf = (node: Record<string, unknown>): Record<string, unknown> | undefined => {
	if (isRecord(node['nativeFlowMessage'])) {
		return node['nativeFlowMessage'] as Record<string, unknown>
	}

	if (isRecord(node['interactiveMessage'])) {
		const interactive = node['interactiveMessage'] as Record<string, unknown>
		return isRecord(interactive['nativeFlowMessage']) ? (interactive['nativeFlowMessage'] as Record<string, unknown>) : interactive
	}

	if (isRecord(node['interactive'])) {
		return node['interactive'] as Record<string, unknown>
	}

	if (node['buttons'] !== undefined) {
		return node
	}

	return undefined
}

/**
 * Relay gate for native-flow messages (D-1483-B): unwrap the recorded
 * ephemeral / view-once / document-with-caption wrappers with a
 * circular guard, locate the flow, and run the full validation list.
 * Returns the validated, normalized flow; anything malformed is a
 * structured rejection — a half-valid message is never relayed.
 */
export const prepareNativeFlowMessageForRelay = (input: unknown): ValidatedNativeFlow => {
	const wrappers: string[] = []
	const visited = new Set<object>()
	let depth = 0
	let current: unknown = input
	for (;;) {
		if (!isRecord(current)) {
			return fail('native-flow-not-found', 'the relayed value carries no native-flow message')
		}

		if (hasDefinitiveFailureFields(current)) {
			return fail('native-flow-not-found', 'a relayed value carrying definitive failure fields carries no native-flow message')
		}

		if (visited.has(current as object)) {
			return fail('native-flow-wrapper-cycle', 'the wrapper chain is circular')
		}

		visited.add(current as object)
		const node = current as Record<string, unknown>
		const flow = flowOf(node)
		if (flow !== undefined) {
			return validateFlow(flow, wrappers)
		}

		let next: unknown
		let wrapper: string | undefined
		for (const key of WRAPPER_KEYS) {
			const value = node[key]
			if (isRecord(value)) {
				wrapper = key
				next = isRecord(value['message']) ? value['message'] : value
				break
			}
		}

		if (wrapper === undefined) {
			// HB-975 addendum 3: the plain message/content descent
			// counted toward no cap — a 100-layer {message: ...}
			// chain unwrapped freely while 17 wrapper layers were
			// refused. One depth budget governs every layer.
			if (depth >= MAX_UNWRAP_DEPTH) {
				return fail('native-flow-wrapper-too-deep', `the wrapper chain exceeds ${MAX_UNWRAP_DEPTH} layers`)
			}

			if (isRecord(node['message'])) {
				next = node['message']
			} else if (isRecord(node['content'])) {
				next = node['content']
			} else {
				return fail('native-flow-not-found', 'the relayed value carries no native-flow message')
			}
		} else {
			if (depth >= MAX_UNWRAP_DEPTH) {
				return fail('native-flow-wrapper-too-deep', `the wrapper chain exceeds ${MAX_UNWRAP_DEPTH} layers`)
			}

			wrappers.push(wrapper)
		}

		depth += 1

		current = next
	}
}

// ---- builder ---------------------------------------------------------------------------------------

/** Minimal send port: anything that can deliver one content value to one chat. */
export interface NativeFlowSender {
	send: (chatJid: string, content: ContentInput) => Promise<unknown>
}

export interface ReviewAndPayInput {
	currency: string
	referenceId: string
	type: ReviewAndPayType
	items: ReviewAndPayItem[]
	taxAmount?: NativeFlowAmount
	shippingAmount?: NativeFlowAmount
	discountAmount?: NativeFlowAmount
	paymentSettings: { identifier: string } | { identifier: string }[]
	title?: string
	bodyText?: string
	footerText?: string
	messageParamsJson?: string | Record<string, unknown>
}

export interface ReviewAndPayBuildResult {
	payload: ReviewAndPayPayload
	/** The single button's params JSON, exactly as carried on the wire shape. */
	paramsJson: string
	content: ContentInput
	protoBytes: Uint8Array
}

const builderAmount = (value: unknown, what: string): { amount: NativeFlowAmount; big: bigint } => readAmount(value, what)

/**
 * Build a review_and_pay native-flow message (D-1481-I). Subtotal and
 * total are computed here with BigInt arithmetic, so a built message
 * satisfies the relay arithmetic by construction; the built flow is
 * then run through the same relay validator the receive path uses.
 * UI-only: the result is a payment-request payload, never a charge.
 */
export const buildReviewAndPayMessage = (input: ReviewAndPayInput): ReviewAndPayBuildResult => {
	// fix2435 (HB-975 addendum 120): builder input carrying
	// definitive failure fields is an order read marked
	// failed — building it shipped a payment request the
	// caller declared unread, definitive field and all.
	// The input takes the invalid-currency verdict an
	// error-only input already earns; items and entries
	// take the order verdict of their path, amounts the
	// amount verdict through readAmount.
	if (hasDefinitiveFailureFields(input)) {
		fail('review-pay-invalid-currency', 'reviewAndPay input carrying definitive failure fields cannot be built')
	}

	const record = reqRecord(input, 'review-pay-invalid-input', 'reviewAndPay')
	const currencyRaw = reqText(record['currency'], 'review-pay-invalid-currency', 'reviewAndPay.currency')
	if (!/^[A-Za-z]{3}$/.test(currencyRaw)) {
		fail('review-pay-invalid-currency', 'reviewAndPay currency must be a three-letter code')
	}

	const itemsRaw = record['items']
	if (hasDefinitiveFailureFields(itemsRaw)) {
		fail('review-pay-invalid-order', 'reviewAndPay.items carrying definitive failure fields cannot be built')
	}

	if (!isArrayValue(itemsRaw) || itemsRaw.length === 0) {
		fail('review-pay-invalid-order', 'reviewAndPay.items must be a non-empty array')
	}

	let uniformOffset: number | undefined
	const takeOffset = (offset: number, what: string): void => {
		if (uniformOffset === undefined) {
			uniformOffset = offset
			return
		}

		if (offset !== uniformOffset) {
			fail('review-pay-offset-mismatch', `every reviewAndPay amount must share one offset; ${what} differs`, { what })
		}
	}

	let itemSum = 0n
	const items: ReviewAndPayItem[] = boundedSnapshot(itemsRaw as unknown[], MAX_REVIEW_PAY_ITEMS, 'review-pay-invalid-order', 'reviewAndPay.items').map((entry, index) => {
		if (hasDefinitiveFailureFields(entry)) {
			fail('review-pay-invalid-order', `reviewAndPay.items[${index}] carrying definitive failure fields cannot be built`, { index })
		}

		const itemRecord = reqRecord(entry, 'review-pay-invalid-order', `reviewAndPay.items[${index}]`)
		const { amount, big } = builderAmount(itemRecord['amount'], `reviewAndPay.items[${index}].amount`)
		takeOffset(amount.offset, `reviewAndPay.items[${index}].amount`)
		itemSum += big
		if (itemRecord['name'] !== undefined) {
			return { name: reqText(itemRecord['name'], 'review-pay-invalid-order', `reviewAndPay.items[${index}].name`), amount }
		}

		return { amount }
	})
	const offset = uniformOffset as number
	const optional = (value: unknown, what: string): { amount: NativeFlowAmount; big: bigint } => {
		if (value === undefined) {
			return { amount: { value: 0, offset }, big: 0n }
		}

		const parsed = builderAmount(value, what)
		takeOffset(parsed.amount.offset, what)
		return parsed
	}

	const tax = optional(record['taxAmount'], 'reviewAndPay.taxAmount')
	const shipping = optional(record['shippingAmount'], 'reviewAndPay.shippingAmount')
	const discount = optional(record['discountAmount'], 'reviewAndPay.discountAmount')
	const totalBig = itemSum + tax.big + shipping.big - discount.big

	// Canonical payload in the recorded key order; the validator below
	// re-checks every rule (currency, reference, settings, arithmetic).
	const payloadCandidate = {
		currency: currencyRaw.toUpperCase(),
		reference_id: record['referenceId'],
		type: record['type'],
		order: {
			items,
			subtotal: amountFromBig(itemSum, offset, 'subtotal'),
			tax_amount: tax.amount,
			shipping_amount: shipping.amount,
			discount_amount: discount.amount,
			total_amount: amountFromBig(totalBig, offset, 'total_amount')
		},
		payment_settings: record['paymentSettings']
	}
	const payload = validateReviewAndPayParams(payloadCandidate)
	const paramsJson = JSON.stringify(payload)

	// HB-1024: the typed Record form of messageParamsJson was
	// handed to the content verbatim, where the proto encoder's
	// string-only guard always refused it — the shape the type
	// promises and the relay gate accepts could never be built.
	// Stringify a Record here exactly as the relay gate does
	// (HB-975 addendum 3: structured failure on a circular /
	// BigInt-bearing value, 64 KB cap in the gate below); a
	// string passes through, anything else is the gate's
	// structured rejection.
	const rawMessageParams = record['messageParamsJson']
	// fix2435: a messageParamsJson record carrying
	// definitive failure fields used to serialize whole
	// into the wire params — the relay gate's own
	// invalid-message-params verdict, at build time.
	if (hasDefinitiveFailureFields(rawMessageParams)) {
		fail('native-flow-invalid-message-params', 'reviewAndPay.messageParamsJson carrying definitive failure fields cannot be built')
	}

	const interactive: Record<string, unknown> = {
		buttons: [{ name: REVIEW_AND_PAY, paramsJson }],
		messageParamsJson: isRecord(rawMessageParams) ? stringifyParams(rawMessageParams, 'messageParamsJson') : (rawMessageParams ?? '{}')
	}
	if (record['title'] !== undefined) {
		interactive['headerTitle'] = reqText(record['title'], 'review-pay-invalid-input', 'reviewAndPay.title')
	}

	if (record['bodyText'] !== undefined) {
		interactive['bodyText'] = reqText(record['bodyText'], 'review-pay-invalid-input', 'reviewAndPay.bodyText')
	}

	if (record['footerText'] !== undefined) {
		interactive['footerText'] = reqText(record['footerText'], 'review-pay-invalid-input', 'reviewAndPay.footerText')
	}

	const content = { interactive } as unknown as ContentInput
	// One validation path for generate and relay: the built flow must
	// pass the relay gate (64 KB guard included) before it may ship.
	prepareNativeFlowMessageForRelay({ content })
	return { payload, paramsJson, content, protoBytes: buildMessageProto(content) }
}

/** Build and deliver a review_and_pay message through an injected sender port. */
export const sendReviewAndPay = async (sender: NativeFlowSender, chatJid: string, input: ReviewAndPayInput): Promise<unknown> => {
	if (!isRecord(sender)) {
		return fail('native-flow-no-sender', 'sendReviewAndPay needs a sender port with a send method')
	}

	// HB-1004 addendum 58: pin sender.send from one read — a
	// getter flip sent through an unvalidated transport and a
	// throwing second read escaped raw.
	let send: NativeFlowSender['send']
	try {
		send = (sender as NativeFlowSender).send
	} catch {
		return fail('native-flow-no-sender', 'sendReviewAndPay needs a sender port with a send method')
	}

	if (!isLiveFunction(send)) {
		return fail('native-flow-no-sender', 'sendReviewAndPay needs a sender port with a send method')
	}

	// fix2436 (HB-975 addendum 121): a sender or send slot
	// carrying definitive failure fields is a foundation
	// declared failed — refused with the no-sender verdict
	// an error-only sender earns, before anything is built
	// or sent.
	if (hasDefinitiveFailureFields(sender) || hasDefinitiveFailureFields(send)) {
		return fail('native-flow-no-sender', 'sendReviewAndPay sender port carrying definitive failure fields cannot be used')
	}

	// HB-1018 addendum 11: ' @s.whatsapp.net' passed the
	// length+'@' guard and was sent to as a ghost target.
	// HB-953 addendum 3: the target is an address in a known
	// chat domain with a digit user part — ghost domains and
	// the status broadcast reached the sender verbatim.
	// fix2065 (HB-858 addendum 33): the target length is capped
	// at the builder's 256 — a 100.000-char server rode to the
	// sender port whole.
	if (typeof chatJid !== 'string' || chatJid.length === 0 || chatJid.length > 256 || !chatJid.includes('@') || /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(chatJid) || !isDigitChatTarget(chatJid)) {
		return fail('native-flow-invalid-target', 'sendReviewAndPay target must be a chat address in a known domain with a digit user part')
	}

	const built = buildReviewAndPayMessage(input)
	// HB-676 addendum 108: the sender handoff is wrapped
	// like sendViaPort wraps its own — a raw sender throw
	// (or a rejection carrying a revoked value) used to
	// escape this surface with no code. A structured
	// sender failure keeps its own code.
	try {
		const ack: unknown = await adoptThenable(send.call(sender, chatJid, built.content))
		// fix1964 (HB-676 addendum 201): a false/null or
		// primitive/array ack refused the send; void/object
		// acks stay lawful.
		if (isRefusedAck(ack)) {
			return fail('native-flow-sender-failed', 'sendReviewAndPay sender port refused the send')
		}

		return ack
	} catch (error) {
		if (isKernelErrorValue(error)) {
			throw error
		}

		return fail('native-flow-sender-failed', 'sendReviewAndPay sender port failed', {
			reason: safeErrorMessage(error)
		})
	}
}

// ---- legacy interactive -> native-flow conversion (FIX303-EXT F2) --------------------------
// Classic buttons/list shapes are no longer rendered by current clients, so the
// send path converts them to native-flow interactive cards instead: reply buttons
// become quick_reply buttons, a list becomes one single_select button carrying
// the sections. The conversion is a pure shape rewrite — no new proto type is
// invented, the target is the interactive shape the shared encoder already
// knows. A template shape has no v3 input form, so there is nothing to convert
// for it here; if one is ever added, it extends this converter. Malformed
// legacy input is a structured rejection (the legacy encoder would reject
// the same input), never a silent drop. Relay keeps the legacy shape: only
// the send path converts, and only when the caller asks for it.

/** True when the content is a legacy shape the send path converts to a native-flow card. */
export const isLegacyInteractiveContent = (content: ContentInput): boolean => {
	const kind = contentKindOf(content)
	return kind === 'buttons' || kind === 'list'
}

/** HB-982 addendum 47: longest legacy interactive text accepted — a 100.000-char text rode into the converted card whole. */
const MAX_LEGACY_TEXT_LENGTH = 65_536

const reqLegacyText = (value: unknown, what: string): string => {
	// HB-1018 addendum 11: whitespace-only display/label text
	// is empty; internal spaces stay legitimate.
	// HB-1018 addendum 41: the control/C1/bidi/zero-width
	// class is not display content either.
	if (typeof value !== 'string' || value.length > MAX_LEGACY_TEXT_LENGTH || value.trim().length === 0 || /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(value)) {
		fail('legacy-interactive-invalid', `${what} must be a non-empty string within the length cap`, { what })
	}

	return value as string
}

/** HB-1018 addendum 11: button/row ids carry no whitespace at all. */
const reqLegacyIdText = (value: unknown, what: string): string => {
	const text = reqLegacyText(value, what)
	if (/[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(text)) {
		fail('legacy-interactive-invalid', `${what} must not contain whitespace`, { what })
	}

	return text
}

const optLegacyText = (value: unknown, what: string): string | undefined => {
	if (value === undefined) {
		return undefined
	}

	return reqLegacyText(value, what)
}

const reqLegacyRecord = (value: unknown, what: string): Record<string, unknown> => {
	if (!isRecord(value)) {
		fail('legacy-interactive-invalid', `${what} must be an object`, { what })
	}

	return value as Record<string, unknown>
}

// fix2437 (HB-982 addendum 264): one legacy layer under
// the definitive-field judgement — input, array and entry
// layers take the legacy-interactive-invalid verdict an
// error-only layer already earns; the content layer
// itself takes invalid-content in convertLegacyInteractive.
const rejectDefinitiveLegacyLayer = (value: unknown, what: string): void => {
	if (hasDefinitiveFailureFields(value)) {
		fail('legacy-interactive-invalid', `${what} carrying definitive failure fields cannot be converted`, { what })
	}
}

/**
 * Context facets ride the conversion unchanged: a converted card
 * keeps its mentions and quote. groupStatus / spoiler ride along
 * too (HB-1002): the encoder refuses both by name because their
 * wire form is unrecorded, and dropping them here let the default
 * converted send path silently strip a facet the legacy path
 * refuses — a false success the encoder comment forbids.
 */
const copyLegacyContext = (source: Record<string, unknown>, target: Record<string, unknown>): void => {
	for (const key of ['mentions', 'quoted', 'forwardedNewsletter', 'groupStatus', 'spoiler']) {
		// HB-1004 addendum 41: read each facet exactly once — the
		// presence check used to read a valid mentions array and
		// the copy a string from the same getter.
		const value = source[key]
		if (value !== undefined) {
			// HB-1004 addendum 57: mentions were copied but
			// quoted / forwardedNewsletter / groupStatus /
			// spoiler rode as the caller's live objects — a
			// post-conversion mutation rewrote the converted
			// card. Deep-snapshot every facet.
			// HB-1004 addendum 243: mentions take the same
			// guarded snapshot — a bare spread walked the
			// live array, so a throwing element getter
			// escaped raw where the snapshot refuses
			// structurally.
			target[key] = snapshotPlainValue(value)
		}
	}
}

const convertButtons = (input: ButtonsInput): InteractiveInput => {
	rejectDefinitiveLegacyLayer(input, 'buttons')
	const record = input as unknown as Record<string, unknown>
	const contentText = reqLegacyText(record['contentText'], 'buttons.contentText')
	const buttonsRaw = record['buttons']
	rejectDefinitiveLegacyLayer(buttonsRaw, 'buttons.buttons')
	if (!isArrayValue(buttonsRaw) || buttonsRaw.length === 0) {
		fail('legacy-interactive-invalid', 'buttons.buttons must be a non-empty array', { what: 'buttons.buttons' })
	}

	const buttons: InteractiveButtonInput[] = boundedSnapshot(buttonsRaw as unknown[], MAX_FLOW_BUTTONS, 'legacy-interactive-invalid', 'buttons.buttons').map((entry, index) => {
		rejectDefinitiveLegacyLayer(entry, `buttons.buttons[${index}]`)
		const button = reqLegacyRecord(entry, `buttons.buttons[${index}]`)
		const displayText = reqLegacyText(button['displayText'], `buttons.buttons[${index}].displayText`)
		const buttonId = reqLegacyIdText(button['buttonId'], `buttons.buttons[${index}].buttonId`)
		return { name: 'quick_reply', paramsJson: JSON.stringify({ display_text: displayText, id: buttonId }) }
	})
	const interactive: InteractiveInput = { bodyText: contentText, buttons }
	const footerText = optLegacyText(record['footerText'], 'buttons.footerText')
	if (footerText !== undefined) {
		interactive.footerText = footerText
	}

	copyLegacyContext(record, interactive as unknown as Record<string, unknown>)
	return interactive
}

const convertList = (input: ListInput): InteractiveInput => {
	rejectDefinitiveLegacyLayer(input, 'list')
	const record = input as unknown as Record<string, unknown>
	const title = reqLegacyText(record['title'], 'list.title')
	const buttonText = reqLegacyText(record['buttonText'], 'list.buttonText')
	const sectionsRaw = record['sections']
	rejectDefinitiveLegacyLayer(sectionsRaw, 'list.sections')
	if (!isArrayValue(sectionsRaw) || sectionsRaw.length === 0) {
		fail('legacy-interactive-invalid', 'list.sections must be a non-empty array', { what: 'list.sections' })
	}

	// HB-982 addendum 47: the row cap is a TOTAL across sections
	// — the per-section caps alone let 64 sections x 64 rows
	// (4.096 rows) build a 247 KB card whole.
	let totalRows = 0
	const sections = boundedSnapshot(sectionsRaw as unknown[], MAX_FLOW_BUTTONS, 'legacy-interactive-invalid', 'list.sections').map((sectionEntry, sectionIndex) => {
		rejectDefinitiveLegacyLayer(sectionEntry, `list.sections[${sectionIndex}]`)
		const section = reqLegacyRecord(sectionEntry, `list.sections[${sectionIndex}]`)
		const rowsRaw = section['rows']
		rejectDefinitiveLegacyLayer(rowsRaw, `list.sections[${sectionIndex}].rows`)
		if (!isArrayValue(rowsRaw) || rowsRaw.length === 0) {
			fail('legacy-interactive-invalid', `list.sections[${sectionIndex}].rows must be a non-empty array`, {
				what: `list.sections[${sectionIndex}].rows`
			})
		}

		const rowsSnapshot = boundedSnapshot(rowsRaw as unknown[], MAX_FLOW_BUTTONS, 'legacy-interactive-invalid', `list.sections[${sectionIndex}].rows`)
		totalRows += rowsSnapshot.length
		if (totalRows > MAX_FLOW_BUTTONS) {
			fail('legacy-interactive-invalid', `list sections carry at most ${MAX_FLOW_BUTTONS} rows in total`, {
				what: 'list.sections'
			})
		}

		const rows = rowsSnapshot.map((rowEntry, rowIndex) => {
			rejectDefinitiveLegacyLayer(rowEntry, `list.sections[${sectionIndex}].rows[${rowIndex}]`)
			const row = reqLegacyRecord(rowEntry, `list.sections[${sectionIndex}].rows[${rowIndex}]`)
			const rowTitle = reqLegacyText(row['title'], `list.sections[${sectionIndex}].rows[${rowIndex}].title`)
			const rowId = reqLegacyIdText(row['rowId'], `list.sections[${sectionIndex}].rows[${rowIndex}].rowId`)
			const rowDescription = optLegacyText(row['description'], `list.sections[${sectionIndex}].rows[${rowIndex}].description`)
			return { header: '', title: rowTitle, description: rowDescription ?? '', id: rowId }
		})
		const sectionTitle = optLegacyText(section['title'], `list.sections[${sectionIndex}].title`)
		return { title: sectionTitle ?? '', highlight_label: '', rows }
	})
	const interactive: InteractiveInput = {
		headerTitle: title,
		buttons: [{ name: 'single_select', paramsJson: JSON.stringify({ title: buttonText, sections }) }]
	}
	const description = optLegacyText(record['description'], 'list.description')
	if (description !== undefined) {
		interactive.bodyText = description
	}

	const footerText = optLegacyText(record['footerText'], 'list.footerText')
	if (footerText !== undefined) {
		interactive.footerText = footerText
	}

	copyLegacyContext(record, interactive as unknown as Record<string, unknown>)
	return interactive
}

// ---- button vocabulary registry (D-1710-B / D-1767-D + addendum 1) -------------
//
// The native-flow mechanism itself is the recorded interactive shape;
// what the farm deltas add is the button NAME vocabulary on top of it
// (data-level, no new wire shape): D-1710-B recorded 11 names,
// D-1767-D 13 more (two already in D-1710-B), and its addendum 1 a
// further 17 from a second donor registry, together with the
// web-supported flow set, the per-name button limits and the mixing
// rule. Names are validated against this registry by
// checkNativeFlowButtons; an unrecorded name is a structured
// rejection, never a silent pass-through.

/** Button names this tree already carried before the farm deltas. */
export const NATIVE_FLOW_BASE_BUTTON_NAMES: readonly string[] = Object.freeze(['quick_reply', 'single_select', 'cta_url', 'cta_copy', 'review_and_pay'])

/** D-1710-B: 11 additional native-flow button variants. */
export const NATIVE_FLOW_D1710B_BUTTON_NAMES: readonly string[] = Object.freeze([
	'flow',
	'cta_reminder',
	'cta_cancel_reminder',
	'send_location',
	'address_message',
	'catalog_message',
	'review_order',
	'order_details',
	'payment_status',
	'transaction_details',
	'cta_open_webview'
])

/** D-1767-D: names beyond the base set and D-1710-B (the donor listed 13; 11 overlapped). */
export const NATIVE_FLOW_D1767D_BUTTON_NAMES: readonly string[] = Object.freeze(['cta_call', 'payment_info'])

/** D-1767-D addendum 1: 17 further registry names from the second donor. */
export const NATIVE_FLOW_D1767D_ADD1_BUTTON_NAMES: readonly string[] = Object.freeze([
	'booking_confirmation',
	'order_status',
	'payment_method',
	'payment_reminder',
	'message_with_link',
	'message_with_link_status',
	'cta_catalog',
	'galaxy_message',
	'cta_app',
	'call_permission_request',
	'payment_request',
	'api_signup',
	'inapp_signup',
	'form_message',
	'menu_options',
	'a2ui_reply_action',
	'mpm'
])

/** The full recorded native-flow button vocabulary. */
// HB-988 addendum 5: the registries checkNativeFlowButtons
// consults are private — the exported names are defensive
// copies / frozen values. Deleting 'quick_reply' from the
// exported set (or raising the exported limit) used to rewrite
// the validation vocabulary for the whole process.
const NATIVE_FLOW_BUTTON_NAMES_INTERNAL: ReadonlySet<string> = new Set([
	...NATIVE_FLOW_BASE_BUTTON_NAMES,
	...NATIVE_FLOW_D1710B_BUTTON_NAMES,
	...NATIVE_FLOW_D1767D_BUTTON_NAMES,
	...NATIVE_FLOW_D1767D_ADD1_BUTTON_NAMES
])
export const NATIVE_FLOW_BUTTON_NAMES: ReadonlySet<string> = new Set(NATIVE_FLOW_BUTTON_NAMES_INTERNAL)

/** Flows the donor registry records as rendered by the web client (D-1767-D addendum 1); any other recorded name renders on Android only. */
const WEB_SUPPORTED_INTERACTIVE_FLOWS_INTERNAL: ReadonlySet<string> = new Set([
	'quick_reply',
	'cta_call',
	'cta_url',
	'cta_catalog',
	'catalog_message',
	'cta_copy',
	'galaxy_message',
	'order_status',
	'payment_reminder',
	'booking_confirmation',
	'payment_request',
	'api_signup',
	'inapp_signup',
	'cta_app',
	'form_message'
])
export const WEB_SUPPORTED_INTERACTIVE_FLOWS: ReadonlySet<string> = new Set(WEB_SUPPORTED_INTERACTIVE_FLOWS_INTERNAL)

/** Recorded button-name → flow-name mappings (D-1767-D addendum 1, donor registry examples). */
export const NATIVE_FLOW_BUTTON_TO_FLOW: ReadonlyMap<string, string> = new Map([
	['review_and_pay', 'order_details'],
	['review_order', 'order_status'],
	['open_webview', 'message_with_link']
])
// (A Map cannot be frozen against set/delete; nothing in-tree
// consults this export for validation, so it stays a plain
// recorded table — the validated registries above are the
// private-internal ones.)

/** Recorded per-name button limits (D-1767-D addendum 1): quick_reply carries at most 10, every other name at most 3. */
const NATIVE_FLOW_BUTTON_LIMITS_INTERNAL = { quickReply: 10, other: 3 } as const
export const NATIVE_FLOW_BUTTON_LIMITS = Object.freeze({ ...NATIVE_FLOW_BUTTON_LIMITS_INTERNAL })

export interface NativeFlowButtonCheck {
	/** Every button name, in order. */
	names: string[]
	/** Names outside the web-supported set (Android-only rendering), in order of first appearance. */
	androidOnlyNames: string[]
}

/**
 * Validate a native-flow button list against the recorded vocabulary
 * (D-1710-B / D-1767-D + addendum 1): every name must be in the
 * registry, the per-name limits hold, and quick_reply buttons are
 * never mixed with another button kind. Returns the checked names
 * plus the Android-only subset; malformed input is a structured
 * 'content/*' rejection.
 */
export const checkNativeFlowButtons = (buttons: unknown): NativeFlowButtonCheck => {
	if (hasDefinitiveFailureFields(buttons)) {
		fail('native-flow-invalid-button', 'a native-flow button list carrying definitive failure fields cannot be checked', {})
	}

	if (!isArrayValue(buttons) || buttons.length === 0) {
		fail('native-flow-invalid-button', 'a native-flow button list must be a non-empty array', {})
	}

	// Snapshot the elements once (bounded): a getter-backed entry
	// must not validate under one name and count under another.
	const snapshot: unknown[] = []
	for (const entry of buttons as unknown[]) {
		snapshot.push(entry)
		if (snapshot.length > 256) {
			fail('native-flow-invalid-button', 'a native-flow button list carries at most 256 buttons', {})
		}
	}

	const names: string[] = []
	const counts = new Map<string, number>()
	for (const [index, raw] of snapshot.entries()) {
		if (hasDefinitiveFailureFields(raw)) {
			fail('native-flow-invalid-button', `buttons[${index}] carrying definitive failure fields cannot be checked`, { index })
		}

		const button = reqRecord(raw, 'native-flow-invalid-button', `buttons[${index}]`)
		const name = reqText(button['name'], 'native-flow-invalid-button', `buttons[${index}].name`)
		if (!NATIVE_FLOW_BUTTON_NAMES_INTERNAL.has(name)) {
			fail('native-flow-unknown-button', `native-flow button name "${name}" is not in the recorded vocabulary`, { name })
		}

		names.push(name)
		counts.set(name, (counts.get(name) ?? 0) + 1)
	}

	for (const [name, count] of counts) {
		const limit = name === 'quick_reply' ? NATIVE_FLOW_BUTTON_LIMITS_INTERNAL.quickReply : NATIVE_FLOW_BUTTON_LIMITS_INTERNAL.other
		if (count > limit) {
			fail('native-flow-button-limit', `native-flow carries at most ${limit} "${name}" buttons, got ${count}`, { name, count, limit })
		}
	}

	if (counts.has('quick_reply') && counts.size > 1) {
		fail('native-flow-button-mixing', 'quick_reply buttons must not be mixed with other native-flow button kinds', {})
	}

	const androidOnlyNames: string[] = []
	for (const name of names) {
		if (!WEB_SUPPORTED_INTERACTIVE_FLOWS_INTERNAL.has(name) && !androidOnlyNames.includes(name)) {
			androidOnlyNames.push(name)
		}
	}

	return { names, androidOnlyNames }
}

/**
 * Convert a legacy buttons/list content value to the equivalent
 * native-flow interactive card. Any other kind passes through
 * unchanged (the same reference), so the send path can call this
 * unconditionally on the content it is about to build.
 */
export const convertLegacyInteractive = (content: ContentInput): ContentInput => {
	const kind = contentKindOf(content)
	// fix2437: legacy content carrying definitive failure
	// fields is a content read marked failed — converting
	// it shipped a card the caller declared unread. The
	// content layer takes the invalid-content verdict an
	// error-only content already earns; non-legacy kinds
	// keep passing through untouched below.
	if ((kind === 'buttons' || kind === 'list') && hasDefinitiveFailureFields(content)) {
		fail('invalid-content', 'legacy interactive content carrying definitive failure fields cannot be converted')
	}

	if (kind === 'buttons') {
		return { interactive: convertButtons((content as { buttons: ButtonsInput }).buttons) }
	}

	if (kind === 'list') {
		return { interactive: convertList((content as { list: ListInput }).list) }
	}

	return content
}
