// HTML-app validation and the multiplayer prelude (D-1481-G) —
// LOCAL surface.
//
// Recorded facts (spec fragment spec/catalog-fragments/p2-stickers.md,
// written before this code): HTML-app validation carries a 960 KB
// budget and a 1 MB ceiling, with visibility/storage guards named
// but not detailed; a multiplayer prelude exists (wss room/seat,
// reconnect backoff) with no recorded backoff numbers, seat cap, or
// wire layout.
//
// Built for real here, from those facts only:
//   - the ceiling (1048576 bytes, 1 MB read as 1024-based) is enforced
//     with a structured rejection; the budget (983040 bytes) is a
//     reported threshold — over budget is an explicit warning on the
//     result, never a silent pass and never conflated with the
//     ceiling rejection;
//   - caller-declared visibility/storage values are shape-validated
//     (storage quota sanitized and never above the ceiling), while
//     the guard ENFORCEMENT semantics stay DEFERRED per facet — the
//     result names them instead of pretending to enforce them;
//   - the multiplayer prelude is a validated local descriptor (room,
//     seat, wss url parsed first) plus a local reconnect-delay
//     schedule; no socket is opened, because no wss wire layout is
//     recorded — the transport facet is DEFERRED.

import { KernelError } from '../kernel/errors.js'

// ---- errors and recorded bounds -----------------------------------------------------

const fail = (code: string, message: string, context?: Record<string, unknown>): never => {
	throw new KernelError(`htmlapp/${code}`, message, context)
}

/** Recorded budget: 960 KB, read as 1024-based (see the catalog fragment for the stated reading). */
export const HTML_APP_BUDGET_BYTES = 960 * 1024
/** Recorded ceiling: 1 MB, read as 1024-based. Enforced, structured. */
export const HTML_APP_CEILING_BYTES = 1024 * 1024

export const HTML_APP_GUARD_DEFERRED_REASON =
	'visibility/storage guard enforcement rules not recorded in recon-1481 (family D-1481-G); declarations are shape-validated only'

export const MULTIPLAYER_TRANSPORT_DEFERRED_REASON =
	'no wss room/seat wire layout recorded in recon-1481 (family D-1481-G); the prelude is a local descriptor and opens no socket'

const MAX_ROOM_ID_LENGTH = 128
/** Local API cap for a seat index (own design, not a wire fact — see the fragment). */
export const MAX_MULTIPLAYER_SEAT = 1023

// ---- guards ---------------------------------------------------------------------------

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

const reqRecord = (value: unknown, what: string): Record<string, unknown> => {
	if (!isRecord(value)) {
		fail('invalid-input', `${what} must be an object`, { what })
	}

	return value as Record<string, unknown>
}

const reqNonEmptyString = (value: unknown, what: string, maxLength: number): string => {
	if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) {
		fail('invalid-input', `${what} must be a string of 1..${maxLength} characters`, { what })
	}

	return value as string
}

// ---- HTML-app validation ------------------------------------------------------------------

export type HtmlAppVisibility = 'public' | 'unlisted' | 'private'

const VISIBILITIES: readonly HtmlAppVisibility[] = ['public', 'unlisted', 'private']

export interface HtmlAppStorageDeclaration {
	persistent: boolean
	quotaBytes?: number
}

export interface HtmlAppInput {
	html: string | Uint8Array
	visibility?: HtmlAppVisibility
	storage?: HtmlAppStorageDeclaration
}

export interface HtmlAppValidation {
	sizeBytes: number
	budgetBytes: number
	ceilingBytes: number
	/** False when the source is over the recorded budget but under the ceiling: accepted, with this flag as the explicit warning. */
	withinBudget: boolean
	visibility?: HtmlAppVisibility
	storageQuotaBytes?: number
	/** Guard facets whose enforcement is not recorded and therefore not claimed here. */
	deferredGuards: readonly string[]
	deferredReason: string
}

// HB-1004 addendum 84: an own 'byteLength' property shadows the
// typed-array accessor, so a 2 MiB source claiming 10 bytes
// passed the ceiling gate and an empty source claiming 10
// passed the empty gate. Read the prototype getter (the
// media.ts trueByteLength pattern).
const typedArrayByteLength = Object.getOwnPropertyDescriptor(
	Object.getPrototypeOf(Uint8Array).prototype as object,
	'byteLength'
)?.get as ((this: Uint8Array) => number) | undefined

const trueByteLength = (value: Uint8Array): number =>
	typedArrayByteLength ? typedArrayByteLength.call(value) : value.byteLength

const htmlByteLength = (html: unknown): number => {
	if (typeof html === 'string') {
		if (html.length === 0) {
			fail('invalid-input', 'an HTML app source must not be empty', {})
		}

		return new TextEncoder().encode(html as string).byteLength
	}

	if (html instanceof Uint8Array) {
		const length = trueByteLength(html)
		if (length === 0) {
			fail('invalid-input', 'an HTML app source must not be empty', {})
		}

		return length
	}

	return fail('invalid-input', 'an HTML app source must be a string or bytes', {})
}

const validateStorageDeclaration = (value: unknown): HtmlAppStorageDeclaration => {
	const record = reqRecord(value, 'html app storage declaration')
	if (typeof record['persistent'] !== 'boolean') {
		fail('invalid-input', 'storage.persistent must be a boolean', { what: 'storage.persistent' })
	}

	const declaration: HtmlAppStorageDeclaration = { persistent: record['persistent'] as boolean }
	if (record['quotaBytes'] !== undefined) {
		const quota = record['quotaBytes']
		if (typeof quota !== 'number' || !Number.isSafeInteger(quota) || (quota as number) < 0) {
			fail('invalid-input', 'storage.quotaBytes must be a finite non-negative safe integer', { what: 'storage.quotaBytes' })
		}

		if ((quota as number) > HTML_APP_CEILING_BYTES) {
			fail('invalid-input', `storage.quotaBytes must not exceed the ${HTML_APP_CEILING_BYTES}-byte ceiling`, {
				what: 'storage.quotaBytes',
				quotaBytes: quota as number
			})
		}

		declaration.quotaBytes = quota as number
	}

	return declaration
}

/**
 * Validate one HTML app against the recorded size facts. Over the
 * ceiling is a structured rejection ('htmlapp/size-ceiling-exceeded')
 * — the app is not truncated or partially accepted. Over the budget
 * but under the ceiling is accepted with withinBudget=false on the
 * result. Visibility/storage declarations are shape-validated and
 * echoed; their enforcement is listed under deferredGuards.
 */
export const validateHtmlApp = (input: unknown): HtmlAppValidation => {
	const record = reqRecord(input, 'html app input')
	const sizeBytes = htmlByteLength(record['html'])
	if (sizeBytes > HTML_APP_CEILING_BYTES) {
		fail('size-ceiling-exceeded', `HTML app of ${sizeBytes} bytes exceeds the ${HTML_APP_CEILING_BYTES}-byte ceiling`, {
			sizeBytes,
			ceilingBytes: HTML_APP_CEILING_BYTES
		})
	}

	const result: HtmlAppValidation = {
		sizeBytes,
		budgetBytes: HTML_APP_BUDGET_BYTES,
		ceilingBytes: HTML_APP_CEILING_BYTES,
		withinBudget: sizeBytes <= HTML_APP_BUDGET_BYTES,
		deferredGuards: ['visibility', 'storage'],
		deferredReason: HTML_APP_GUARD_DEFERRED_REASON
	}
	// HB-1004 addendum 84: pin visibility once — reading the
	// getter three times let a flipping getter answer a
	// recorded value to the closed-set check and a bogus one
	// to the result.
	const visibility = record['visibility']
	if (visibility !== undefined) {
		if (!(VISIBILITIES as readonly string[]).includes(visibility as string)) {
			fail('invalid-input', `visibility must be one of: ${VISIBILITIES.join(', ')}`, { what: 'visibility' })
		}

		result.visibility = visibility as HtmlAppVisibility
	}

	if (record['storage'] !== undefined) {
		const storage = validateStorageDeclaration(record['storage'])
		if (storage.quotaBytes !== undefined) {
			result.storageQuotaBytes = storage.quotaBytes
		}
	}

	return result
}

// ---- multiplayer prelude ---------------------------------------------------------------------

/** Local reconnect schedule (own design, not a recorded fact): 500 ms doubling to a 30 s cap. */
export const MULTIPLAYER_RECONNECT_INITIAL_MS = 500
export const MULTIPLAYER_RECONNECT_MAX_MS = 30_000
const MAX_RECONNECT_ATTEMPT = 20

/**
 * Delay before reconnect attempt `attempt` (0-based): exponential
 * doubling from the initial delay, clamped at the cap. The attempt
 * is sanitized at the boundary — a non-finite or out-of-range attempt
 * is a structured rejection, never a silently huge timer value.
 */
export const multiplayerReconnectDelayMs = (attempt: unknown): number => {
	if (typeof attempt !== 'number' || !Number.isSafeInteger(attempt) || (attempt as number) < 0 || (attempt as number) > MAX_RECONNECT_ATTEMPT) {
		fail('invalid-input', `a reconnect attempt must be a safe integer in 0..${MAX_RECONNECT_ATTEMPT}`, { attempt: String(attempt) })
	}

	return Math.min(MULTIPLAYER_RECONNECT_MAX_MS, MULTIPLAYER_RECONNECT_INITIAL_MS * 2 ** (attempt as number))
}

export interface MultiplayerPreludeInput {
	roomId: string
	seat?: number
	url: string
}

export interface MultiplayerPrelude {
	kind: 'html-multiplayer-prelude'
	roomId: string
	seat?: number
	/** The parsed wss url, normalised by the URL parser. */
	url: string
	hostname: string
	reconnect: {
		initialDelayMs: number
		maxDelayMs: number
	}
	/** The transport facet this prelude does not perform. */
	deferredTransport: string
}

/**
 * Build the local multiplayer prelude descriptor: the wss url is
 * parsed first (wss only, no embedded credentials) and the room/seat
 * are sanitized, so a descriptor can never carry a url whose parse
 * reaches somewhere other than its string suggests. No socket is
 * opened — the recorded surface names the prelude, not its wire
 * layout, so transport stays deferred (see deferredTransport).
 */
export const buildMultiplayerPrelude = (input: unknown): MultiplayerPrelude => {
	const record = reqRecord(input, 'multiplayer prelude input')
	const roomId = reqNonEmptyString(record['roomId'], 'multiplayer roomId', MAX_ROOM_ID_LENGTH)
	const rawUrl = reqNonEmptyString(record['url'], 'multiplayer url', 4096)
	let parsed: URL
	try {
		parsed = new URL(rawUrl)
	} catch {
		return fail('invalid-input', 'a multiplayer url must be a valid URL', { what: 'multiplayer url' })
	}

	if (parsed.protocol !== 'wss:') {
		fail('invalid-input', 'a multiplayer url must use wss', { scheme: parsed.protocol })
	}

	if (parsed.username.length > 0 || parsed.password.length > 0) {
		fail('invalid-input', 'a multiplayer url must not carry credentials', {})
	}

	if (parsed.hostname.length === 0) {
		fail('invalid-input', 'a multiplayer url must carry a hostname', {})
	}

	const prelude: MultiplayerPrelude = {
		kind: 'html-multiplayer-prelude',
		roomId,
		url: parsed.toString(),
		hostname: parsed.hostname,
		reconnect: { initialDelayMs: MULTIPLAYER_RECONNECT_INITIAL_MS, maxDelayMs: MULTIPLAYER_RECONNECT_MAX_MS },
		deferredTransport: MULTIPLAYER_TRANSPORT_DEFERRED_REASON
	}
	if (record['seat'] !== undefined) {
		const seat = record['seat']
		if (typeof seat !== 'number' || !Number.isSafeInteger(seat) || (seat as number) < 0 || (seat as number) > MAX_MULTIPLAYER_SEAT) {
			fail('invalid-input', `a multiplayer seat must be a safe integer in 0..${MAX_MULTIPLAYER_SEAT}`, { what: 'multiplayer seat' })
		}

		prelude.seat = seat as number
	}

	return prelude
}
