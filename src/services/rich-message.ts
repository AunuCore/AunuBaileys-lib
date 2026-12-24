// Rich message primitive builder (spec/content-catalog.md, the rich
// response entry and its builder sub-entry).
//
// Callers describe a rich message as a list of structured primitives.
// This module validates every primitive at the boundary and compiles
// the ones whose wire shape is recorded in the catalog into the rich
// response content shape, through the ONE shared encoder in
// message-proto.ts — so a built rich message and a relayed one can
// never diverge (invariant D).
//
// Honesty rule: a primitive whose sub-message shape is NOT recorded in
// the catalog is never encoded with invented wire fields and never
// dropped silently. It is validated like every other primitive and
// then reported back in the result's `deferred` list, per primitive,
// so the caller decides what to do with it. A primitive list with no
// encodable primitive at all is a structured refusal, not an empty
// rich message.
//
// The same primitives can be wrapped as a pending edit: a protocol
// message (outer field 12) carrying the target message key, the edit
// type of the protocol type enum already partially recorded in
// message-proto.ts (share-phone 11, limit-sharing 27), and the rebuilt
// rich message embedded whole as the edited message (field 14).

import { classifyAddress } from '../identity/identity.js'
import { parseJid } from '../kernel/codec/jid.js'
import { KernelError } from '../kernel/errors.js'
import { copyIntrinsicBytes, intrinsicByteLength } from '../kernel/safe-render.js'
import { ProtoWriter, readProtoFields } from '../kernel/session/proto.js'
import {
	buildMessageProto,
	parseMessageProto,
	type AiRichInput,
	type ContentInput,
	type MessageKeyInput
} from './message-proto.js'

// ---- errors and bounds ------------------------------------------------------

const fail = (code: string, message: string, context?: Record<string, unknown>): never => {
	throw new KernelError(`content/${code}`, message, context)
}

// HB-1004 addendum 225: Array.isArray on a revoked proxy throws a
// raw TypeError; the guarded probe answers false so the site's
// structured refusal runs instead.
const isArrayValue = (value: unknown): value is unknown[] => {
	try {
		return Array.isArray(value)
	} catch {
		return false
	}
}

// HB-1004 addendum 244: instanceof runs getPrototypeOf
// on the host value — a revoked proxy throws afresh
// inside the shape probe.
const isBytes = (value: unknown): value is Uint8Array => {
	try {
		return value instanceof Uint8Array
	} catch {
		return false
	}
}

// fix2369 (HB-1066 addendum 2): material carrying a
// definitive refusal field — acknowledged:false or a
// present, non-empty error/errors — states its own
// failure, so a lawful primitive list, primitive, key or
// edit bytes riding beside it must not compile, build or
// parse as success. An empty refusal (error 0, an empty
// list, an empty string) states nothing, and a throwing
// accessor is unreadable, hence refused, never a raw escape.
const hasDefinitiveRefusal = (value: unknown): boolean => {
	try {
		if (value === null || typeof value !== 'object') {
			return false
		}

		const record = value as Record<string, unknown>
		if (record['acknowledged'] === false) {
			return true
		}

		const error = record['error']
		if (Boolean(error) && !(isArrayValue(error) && error.length === 0)) {
			return true
		}

		const errors = record['errors']
		return Boolean(errors) && !(isArrayValue(errors) && errors.length === 0)
	} catch {
		return true
	}
}

/** Bounded collections (invariant A): a caller-built primitive list gets an explicit cap, like every other collection in the tree. */
export const MAX_RICH_PRIMITIVES = 64

const MAX_RICH_TEXT_LENGTH = 65536
/** HB-982 addendum 138: exported so the builder enforces the same table bounds at add time the compiler enforces at build time. */
export const MAX_TABLE_ROWS = 256
export const MAX_TABLE_CELLS = 64
const MAX_HSCROLL_ITEMS = 64
/** HB-1066 addendum 1: widget bounds — events per calendar list, facets per layout, and the epoch-ms ceiling for event stamps. */
const MAX_WIDGET_EVENTS = 64
const MAX_WIDGET_FACETS = 16
const MAX_WIDGET_EPOCH_MS = 4_102_444_800_000
const MAX_SOURCES = 32
export const MAX_SUGGESTIONS = 32
const MAX_CITATIONS = 64
const MAX_ENTITIES = 64

/** Protocol message type for a message edit, from the same protocol type enum whose other values are recorded in message-proto.ts. */
export const RICH_EDIT_PROTOCOL_TYPE = 14

const DEFERRED_REASON =
	'no sub-message shape for this primitive is recorded in spec/content-catalog.md; encoding it would require inventing wire fields'

// ---- public primitive shapes --------------------------------------------------

export interface RichCitation {
	/** Inclusive start offset into the owning text primitive, in UTF-16 code units. */
	startIndex: number
	/** Exclusive end offset into the owning text primitive; must be greater than startIndex and within the text. */
	endIndex: number
	title?: string
	url?: string
}

export interface RichInlineEntity {
	/** Entity style name, for example a weight or emphasis marker understood by the caller. */
	type: string
	/** Start offset into the owning text primitive, in UTF-16 code units. */
	offset: number
	/** Span length in UTF-16 code units; the span must stay inside the text. */
	length: number
}

export interface RichTextPrimitive {
	kind: 'text'
	text: string
	citations?: RichCitation[]
	entities?: RichInlineEntity[]
}

export interface RichCodePrimitive {
	kind: 'code'
	code: string
	language?: string
}

export interface RichTablePrimitive {
	kind: 'table'
	rows: string[][]
}

export interface RichHtmlPrimitive {
	kind: 'html'
	html: string
}

export interface RichImagePrimitive {
	kind: 'image'
	url: string
	caption?: string
}

export interface RichImageV2Primitive {
	kind: 'imageV2'
	url: string
	caption?: string
}

export interface RichHscrollItem {
	id: string
	title: string
}

export interface RichHscrollPrimitive {
	kind: 'hscroll'
	items: RichHscrollItem[]
}

export interface RichSource {
	title: string
	url: string
}

export interface RichSourcesPrimitive {
	kind: 'sources'
	sources: RichSource[]
}

export interface RichTipPrimitive {
	kind: 'tip'
	text: string
}

export interface RichSuggestionsPrimitive {
	kind: 'suggestions'
	suggestions: string[]
}

export interface RichFooterPrimitive {
	kind: 'footer'
	text: string
}

export interface RichFooterActionPrimitive {
	kind: 'footerAction'
	label: string
	url?: string
	actionId?: string
}

/**
 * HB-1066 addendum 1: the 3P-widget primitive family —
 * a widget header, a calendar event list, a call to
 * action, and a toast, carried by a layout view model
 * inside the unified-response JSON payload (field 3
 * data). The recorded type names are
 * GenAI3PExtWidgetPrimitive with
 * GenAI3PExtWidgetStandardHeader,
 * GenAI3PExtCalendarEventList, GenAI3PExtWidgetCTA
 * (state PENDING, kind OTHER by default), and
 * GenAI3PExtWidgetToast facets, under
 * GenAISingleLayoutViewModel /
 * GenAIHScrollLayoutViewModel /
 * GenAIActionRowLayoutViewModel layouts.
 */
export interface RichWidgetHeaderPrimitive {
	kind: 'widgetHeader'
	title: string
	subtitle?: string
}

export interface RichWidgetCalendarEvent {
	title: string
	startMs?: number
	endMs?: number
}

export interface RichWidgetCalendarPrimitive {
	kind: 'widgetCalendar'
	events: RichWidgetCalendarEvent[]
	/** Label of the calendar's call to action, when stated. */
	ctaLabel?: string
}

export interface RichWidgetCtaPrimitive {
	kind: 'widgetCta'
	label: string
	ctaKind?: string
	state?: string
}

export interface RichWidgetToastPrimitive {
	kind: 'widgetToast'
	text: string
}

export type RichWidgetFacetPrimitive =
	| RichWidgetHeaderPrimitive
	| RichWidgetCalendarPrimitive
	| RichWidgetCtaPrimitive
	| RichWidgetToastPrimitive

export type RichWidgetLayout = 'single' | 'hscroll' | 'actionRow'

export interface RichWidgetLayoutPrimitive {
	kind: 'widgetLayout'
	layout: RichWidgetLayout
	items: RichWidgetFacetPrimitive[]
}

export type RichPrimitive =
	| RichWidgetFacetPrimitive
	| RichWidgetLayoutPrimitive
	| RichTextPrimitive
	| RichCodePrimitive
	| RichTablePrimitive
	| RichHtmlPrimitive
	| RichImagePrimitive
	| RichImageV2Primitive
	| RichHscrollPrimitive
	| RichSourcesPrimitive
	| RichTipPrimitive
	| RichSuggestionsPrimitive
	| RichFooterPrimitive
	| RichFooterActionPrimitive

/** One primitive (or one facet of a text primitive) that was validated but has no recorded wire shape yet. */
export interface RichDeferred {
	/** Index of the owning primitive in the caller's list. */
	index: number
	kind: string
	reason: string
}

export interface CompiledRichMessage {
	content: ContentInput
	deferred: RichDeferred[]
}

export interface BuiltRichMessage extends CompiledRichMessage {
	protoBytes: Uint8Array
}

export interface BuiltRichEdit extends CompiledRichMessage {
	protoBytes: Uint8Array
	/** The validated target key the edit applies to. */
	key: MessageKeyInput
}

export interface ParsedRichEdit {
	key: MessageKeyInput
	content: ContentInput
}

// ---- input guards ---------------------------------------------------------------

// HB-1004 addendum 243: the record probe rides the
// guarded isArrayValue — a bare Array.isArray throws on
// a revoked proxy, replacing the structured refusal
// with a raw TypeError.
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

const reqRecord = (value: unknown, what: string): Record<string, unknown> => {
	if (!isRecord(value)) {
		fail('rich-invalid-primitive', `${what} must be an object`, { what })
	}

	return value as Record<string, unknown>
}

const reqText = (value: unknown, what: string): string => {
	// HB-1018 addendum 11: whitespace-only label/display text
	// is empty; internal spaces stay legitimate.
	if (typeof value !== 'string' || (value as string).trim().length === 0) {
		fail('rich-invalid-primitive', `${what} must be a non-empty string`, { what })
	}

	if ((value as string).length > MAX_RICH_TEXT_LENGTH) {
		fail('rich-invalid-primitive', `${what} exceeds the ${MAX_RICH_TEXT_LENGTH}-character cap`, { what, length: (value as string).length })
	}

	return value as string
}

/**
 * The table-cell / suggestion text gate (HB-982 addendum
 * 162): reqText's trim-empty and length cap, plus the
 * control/C1/bidi/zero-width and lone-surrogate classes
 * the builder's text gate refuses — a deferred primitive
 * is retained and rendered as display text, so it takes
 * the display-text class, not a bare typeof.
 */
const reqCellText = (value: unknown, what: string): string => {
	const text = reqText(value, what)
	if (/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(text)) {
		fail('rich-invalid-primitive', `${what} must not contain control or invisible characters`, { what })
	}

	return text
}

const optText = (value: unknown, what: string): void => {
	if (value === undefined) {
		return
	}

	if (typeof value !== 'string' || value.trim().length === 0) {
		fail('rich-invalid-primitive', `${what} must be a non-empty string when present`, { what })
	}
}

/** HB-1018 addendum 11: identifier-shaped values (hscroll item id) carry no whitespace at all. */
const reqIdText = (value: unknown, what: string): string => {
	const text = reqText(value, what)
	if (/\s/.test(text)) {
		fail('rich-invalid-primitive', `${what} must not contain whitespace`, { what })
	}

	return text
}

/** HB-1018 addendum 11: an optional identifier (footer actionId) carries no whitespace at all when present. */
const optIdText = (value: unknown, what: string): void => {
	optText(value, what)
	if (typeof value === 'string' && /\s/.test(value)) {
		fail('rich-invalid-primitive', `${what} must not contain whitespace`, { what })
	}
}

/** Wire-adjacent numbers are sanitized at the boundary: safe integers inside an explicit range, never a bare typeof check. */
const reqIndex = (value: unknown, what: string): number => {
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
		fail('rich-invalid-primitive', `${what} must be a finite non-negative safe integer`, { what })
	}

	return value as number
}

const reqList = (value: unknown, what: string, max: number): unknown[] => {
	if (!isArrayValue(value) || value.length === 0 || value.length > max) {
		fail('rich-invalid-primitive', `${what} must be an array of 1..${max} entries`, { what })
	}

	return value as unknown[]
}

const validateCitations = (value: unknown, textLength: number, what: string): void => {
	if (value === undefined) {
		return
	}

	// An empty list is a valid no-op (HB-581): the compiler itself
	// treats a present-but-empty citations/entities list as absent,
	// so the validator must not reject what compilation accepts.
	if (isArrayValue(value) && value.length === 0) {
		return
	}

	for (const entry of reqList(value, what, MAX_CITATIONS)) {
		const citation = reqRecord(entry, `${what} entry`)
		const start = reqIndex(citation['startIndex'], `${what}.startIndex`)
		const end = reqIndex(citation['endIndex'], `${what}.endIndex`)
		if (end <= start || end > textLength) {
			fail('rich-invalid-primitive', `${what} needs startIndex < endIndex within the owning text`, {
				what,
				startIndex: start,
				endIndex: end,
				textLength
			})
		}

		optText(citation['title'], `${what}.title`)
		optText(citation['url'], `${what}.url`)
	}
}

const validateEntities = (value: unknown, textLength: number, what: string): void => {
	if (value === undefined) {
		return
	}

	// Empty list: valid no-op, exactly as for citations (HB-581).
	if (isArrayValue(value) && value.length === 0) {
		return
	}

	for (const entry of reqList(value, what, MAX_ENTITIES)) {
		const entity = reqRecord(entry, `${what} entry`)
		if (typeof entity['type'] !== 'string' || (entity['type'] as string).length === 0) {
			fail('rich-invalid-primitive', `${what}.type must be a non-empty string`, { what })
		}

		const offset = reqIndex(entity['offset'], `${what}.offset`)
		const length = reqIndex(entity['length'], `${what}.length`)
		if (length === 0 || offset + length > textLength) {
			fail('rich-invalid-primitive', `${what} needs a positive length staying inside the owning text`, {
				what,
				offset,
				length,
				textLength
			})
		}
	}
}

const validateDeferredPrimitive = (kind: string, record: Record<string, unknown>, what: string): void => {
	switch (kind) {
		case 'code': {
			reqText(record['code'], `${what}.code`)
			optText(record['language'], `${what}.language`)
			return
		}
		case 'table': {
			for (const row of reqList(record['rows'], `${what}.rows`, MAX_TABLE_ROWS)) {
				for (const cell of reqList(row, `${what}.rows entry`, MAX_TABLE_CELLS)) {
					// HB-982 addendum 162: a cell takes the
					// full text gate — the typeof-only check
					// let empty, control-bearing and
					// unbounded cells validate although the
					// count caps beside it were enforced.
					reqCellText(cell, `${what}.rows cell`)
				}
			}

			return
		}
		case 'html': {
			reqText(record['html'], `${what}.html`)
			return
		}
		case 'image':
		case 'imageV2': {
			reqText(record['url'], `${what}.url`)
			optText(record['caption'], `${what}.caption`)
			return
		}
		case 'hscroll': {
			for (const item of reqList(record['items'], `${what}.items`, MAX_HSCROLL_ITEMS)) {
				const entry = reqRecord(item, `${what}.items entry`)
				reqIdText(entry['id'], `${what}.items.id`)
				reqText(entry['title'], `${what}.items.title`)
			}

			return
		}
		case 'sources': {
			for (const source of reqList(record['sources'], `${what}.sources`, MAX_SOURCES)) {
				const entry = reqRecord(source, `${what}.sources entry`)
				reqText(entry['title'], `${what}.sources.title`)
				reqText(entry['url'], `${what}.sources.url`)
			}

			return
		}
		case 'tip':
		case 'footer': {
			reqText(record['text'], `${what}.text`)
			return
		}
		case 'suggestions': {
			for (const suggestion of reqList(record['suggestions'], `${what}.suggestions`, MAX_SUGGESTIONS)) {
				// HB-982 addendum 162: same text gate as
				// the table cells above.
				reqCellText(suggestion, `${what}.suggestions entry`)
			}

			return
		}
		case 'footerAction': {
			reqText(record['label'], `${what}.label`)
			optText(record['url'], `${what}.url`)
			optIdText(record['actionId'], `${what}.actionId`)
			return
		}
		default: {
			fail('rich-invalid-primitive', `unknown rich primitive kind "${kind}"`, { what, kind })
		}
	}
}

// ---- 3P-widget primitives (HB-1066 addendum 1) ------------------------------------

const WIDGET_LAYOUT_TYPES: Record<RichWidgetLayout, string> = {
	single: 'GenAISingleLayoutViewModel',
	hscroll: 'GenAIHScrollLayoutViewModel',
	actionRow: 'GenAIActionRowLayoutViewModel'
}

const reqWidgetEpochMs = (value: unknown, what: string): number | undefined => {
	if (value === undefined) {
		return undefined
	}

	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > MAX_WIDGET_EPOCH_MS) {
		fail('rich-invalid-primitive', `${what} must be an epoch-millisecond safe integer within the year-2100 ceiling when present`, { what })
	}

	return value as number
}

/** Validate one widget facet and return its normalized form. */
const validateWidgetFacet = (kind: string, record: Record<string, unknown>, what: string): RichWidgetFacetPrimitive => {
	switch (kind) {
		case 'widgetHeader': {
			const title = reqText(record['title'], `${what}.title`)
			optText(record['subtitle'], `${what}.subtitle`)
			return { kind: 'widgetHeader', title, ...(record['subtitle'] !== undefined ? { subtitle: record['subtitle'] as string } : {}) }
		}
		case 'widgetCalendar': {
			const events: RichWidgetCalendarEvent[] = []
			for (const entry of reqList(record['events'], `${what}.events`, MAX_WIDGET_EVENTS)) {
				const event = reqRecord(entry, `${what}.events entry`)
				const title = reqText(event['title'], `${what}.events.title`)
				const startMs = reqWidgetEpochMs(event['startMs'], `${what}.events.startMs`)
				const endMs = reqWidgetEpochMs(event['endMs'], `${what}.events.endMs`)
				if (startMs !== undefined && endMs !== undefined && endMs < startMs) {
					fail('rich-invalid-primitive', `${what}.events needs endMs at or after startMs`, { what })
				}

				events.push({
					title,
					...(startMs !== undefined ? { startMs } : {}),
					...(endMs !== undefined ? { endMs } : {})
				})
			}

			optText(record['ctaLabel'], `${what}.ctaLabel`)
			return { kind: 'widgetCalendar', events, ...(record['ctaLabel'] !== undefined ? { ctaLabel: record['ctaLabel'] as string } : {}) }
		}
		case 'widgetCta': {
			const label = reqText(record['label'], `${what}.label`)
			optIdText(record['ctaKind'], `${what}.ctaKind`)
			optIdText(record['state'], `${what}.state`)
			return {
				kind: 'widgetCta',
				label,
				...(record['ctaKind'] !== undefined ? { ctaKind: record['ctaKind'] as string } : {}),
				...(record['state'] !== undefined ? { state: record['state'] as string } : {})
			}
		}
		case 'widgetToast': {
			return { kind: 'widgetToast', text: reqText(record['text'], `${what}.text`) }
		}
		default: {
			return fail('rich-invalid-primitive', `unknown rich widget facet kind "${kind}"`, { what, kind })
		}
	}
}

const isWidgetFacetKind = (kind: string): boolean =>
	kind === 'widgetHeader' || kind === 'widgetCalendar' || kind === 'widgetCta' || kind === 'widgetToast'

/** Build one GenAI3PExtWidgetPrimitive JSON object from a facet group (at most one facet of each kind). */
const buildWidgetPrimitiveJson = (facets: readonly RichWidgetFacetPrimitive[], what: string): Record<string, unknown> => {
	const widget: Record<string, unknown> = { type: 'GenAI3PExtWidgetPrimitive' }
	let body: Record<string, unknown> | undefined
	for (const facet of facets) {
		switch (facet.kind) {
			case 'widgetHeader': {
				if (widget['header'] !== undefined) {
					fail('rich-invalid-primitive', `${what} carries two widget headers`, { what })
				}

				widget['header'] = {
					type: 'GenAI3PExtWidgetStandardHeader',
					title: facet.title,
					...(facet.subtitle !== undefined ? { subtitle: facet.subtitle } : {})
				}
				break
			}
			case 'widgetCalendar': {
				if (body !== undefined) {
					fail('rich-invalid-primitive', `${what} carries two widget bodies`, { what })
				}

				body = {
					type: 'GenAI3PExtCalendarEventList',
					events: facet.events.map((event) => ({
						title: event.title,
						...(event.startMs !== undefined ? { startMs: event.startMs } : {}),
						...(event.endMs !== undefined ? { endMs: event.endMs } : {})
					}))
				}
				if (facet.ctaLabel !== undefined) {
					// Label only: kind/state on the wire mark a
					// standalone widgetCta facet, so the calendar's
					// own call to action stays distinguishable.
					body['cta'] = { type: 'GenAI3PExtWidgetCTA', label: facet.ctaLabel }
				}

				break
			}
			case 'widgetCta': {
				body ??= {}
				if (body['cta'] !== undefined) {
					fail('rich-invalid-primitive', `${what} carries two widget calls to action`, { what })
				}

				body['cta'] = {
					type: 'GenAI3PExtWidgetCTA',
					label: facet.label,
					kind: facet.ctaKind ?? 'OTHER',
					state: facet.state ?? 'PENDING'
				}
				break
			}
			case 'widgetToast': {
				if (widget['toast'] !== undefined) {
					fail('rich-invalid-primitive', `${what} carries two widget toasts`, { what })
				}

				widget['toast'] = { type: 'GenAI3PExtWidgetToast', text: facet.text }
				break
			}
		}
	}

	if (body !== undefined) {
		widget['body'] = body
	}

	return widget
}

/** Encode validated widget view models into the unified-response JSON payload. */
const buildWidgetDataJson = (viewModels: readonly { layout: RichWidgetLayout; facets: RichWidgetFacetPrimitive[] }[]): string =>
	JSON.stringify({
		viewModels: viewModels.map((viewModel) => ({
			type: WIDGET_LAYOUT_TYPES[viewModel.layout],
			primitives: [buildWidgetPrimitiveJson(viewModel.facets, 'widget view model')]
		}))
	})

// fix2438 (HB-1066 addendum 3): one parsed-JSON widget
// layer under the definitive-field judgement — a root,
// view model, primitive, header, body, CTA, toast or
// calendar event record carrying acknowledged:false or a
// non-empty error/errors inside the JSON is a widget read
// marked failed, and parsing it surfaced facets the
// payload itself disowned. Every layer takes the
// rich-invalid-primitive verdict an error-only layer
// already earns.
const rejectDefinitiveWidgetLayer = (value: unknown, what: string): void => {
	if (hasDefinitiveRefusal(value)) {
		fail('rich-invalid-primitive', `${what} carrying definitive failure fields cannot be parsed`, { what })
	}
}

const parseWidgetPrimitiveJson = (value: unknown, what: string): RichWidgetFacetPrimitive[] => {
	rejectDefinitiveWidgetLayer(value, what)
	const widget = reqRecord(value, what)
	if (widget['type'] !== 'GenAI3PExtWidgetPrimitive') {
		fail('rich-invalid-primitive', `${what} is not a GenAI3PExtWidgetPrimitive`, { what })
	}

	const facets: RichWidgetFacetPrimitive[] = []
	const header = widget['header']
	if (header !== undefined) {
		rejectDefinitiveWidgetLayer(header, `${what}.header`)
		const headerRecord = reqRecord(header, `${what}.header`)
		if (headerRecord['type'] !== 'GenAI3PExtWidgetStandardHeader') {
			fail('rich-invalid-primitive', `${what}.header is not a GenAI3PExtWidgetStandardHeader`, { what })
		}

		facets.push(validateWidgetFacet('widgetHeader', headerRecord, `${what}.header`))
	}

	const body = widget['body']
	if (body !== undefined) {
		rejectDefinitiveWidgetLayer(body, `${what}.body`)
		const bodyRecord = reqRecord(body, `${what}.body`)
		let ctaFacet: RichWidgetCtaPrimitive | undefined
		const cta = bodyRecord['cta']
		if (cta !== undefined) {
			rejectDefinitiveWidgetLayer(cta, `${what}.body.cta`)
			const ctaRecord = reqRecord(cta, `${what}.body.cta`)
			if (ctaRecord['type'] !== 'GenAI3PExtWidgetCTA') {
				fail('rich-invalid-primitive', `${what}.body.cta is not a GenAI3PExtWidgetCTA`, { what })
			}

			ctaFacet = validateWidgetFacet('widgetCta', { label: ctaRecord['label'], ctaKind: ctaRecord['kind'], state: ctaRecord['state'] }, `${what}.body.cta`) as RichWidgetCtaPrimitive
		}

		if (bodyRecord['type'] === 'GenAI3PExtCalendarEventList') {
			// fix2438: the calendar event entries are parsed
			// JSON layers too, judged before the facet
			// validator reads them (bounded by its own cap).
			const eventsRaw = bodyRecord['events']
			if (isArrayValue(eventsRaw)) {
				for (const entry of (eventsRaw as unknown[]).slice(0, MAX_WIDGET_EVENTS + 1)) {
					rejectDefinitiveWidgetLayer(entry, `${what}.body.events entry`)
				}
			}

			// A kind/state-bearing CTA is a standalone widgetCta
			// facet; a label-only CTA is the calendar's ctaLabel.
			const standaloneCta = ctaFacet !== undefined && (ctaFacet.ctaKind !== undefined || ctaFacet.state !== undefined)
			facets.push(
				validateWidgetFacet(
					'widgetCalendar',
					{ events: bodyRecord['events'], ...(ctaFacet !== undefined && !standaloneCta ? { ctaLabel: ctaFacet.label } : {}) },
					`${what}.body`
				)
			)
			if (ctaFacet !== undefined && standaloneCta) {
				facets.push(ctaFacet)
			}
		} else if (ctaFacet !== undefined && Object.keys(bodyRecord).every((key) => key === 'cta')) {
			facets.push(ctaFacet)
		} else {
			fail('rich-invalid-primitive', `${what}.body is not a recorded widget body`, { what })
		}
	}

	const toast = widget['toast']
	if (toast !== undefined) {
		rejectDefinitiveWidgetLayer(toast, `${what}.toast`)
		const toastRecord = reqRecord(toast, `${what}.toast`)
		if (toastRecord['type'] !== 'GenAI3PExtWidgetToast') {
			fail('rich-invalid-primitive', `${what}.toast is not a GenAI3PExtWidgetToast`, { what })
		}

		facets.push(validateWidgetFacet('widgetToast', toastRecord, `${what}.toast`))
	}

	if (facets.length === 0) {
		fail('rich-invalid-primitive', `${what} carries no widget facet`, { what })
	}

	return facets
}

/**
 * Parse a unified-response JSON payload back into the
 * widget primitives it carries (HB-1066 addendum 1) —
 * the decode half of the widget encode, validating the
 * recorded type names and every facet at the boundary.
 */
export const parseRich3pWidgetData = (data: unknown): RichPrimitive[] => {
	if (typeof data !== 'string' || data.length === 0 || data.length > MAX_RICH_TEXT_LENGTH * 4) {
		fail('rich-invalid-primitive', 'a rich 3P-widget payload must be a non-empty JSON string within the cap')
	}

	let parsed: unknown
	try {
		parsed = JSON.parse(data as string)
	} catch {
		fail('rich-invalid-primitive', 'a rich 3P-widget payload is not readable JSON')
	}

	rejectDefinitiveWidgetLayer(parsed, 'rich 3P-widget payload')
	const root = reqRecord(parsed, 'rich 3P-widget payload')
	const primitives: RichPrimitive[] = []
	for (const entry of reqList(root['viewModels'], 'rich 3P-widget payload.viewModels', MAX_RICH_PRIMITIVES)) {
		rejectDefinitiveWidgetLayer(entry, 'rich 3P-widget payload.viewModels entry')
		const viewModel = reqRecord(entry, 'rich 3P-widget payload.viewModels entry')
		const layoutType = viewModel['type']
		let layout: RichWidgetLayout
		if (layoutType === WIDGET_LAYOUT_TYPES.single) {
			layout = 'single'
		} else if (layoutType === WIDGET_LAYOUT_TYPES.hscroll) {
			layout = 'hscroll'
		} else if (layoutType === WIDGET_LAYOUT_TYPES.actionRow) {
			layout = 'actionRow'
		} else {
			return fail('rich-invalid-primitive', 'a rich 3P-widget view model is not a recorded layout', {})
		}

		const facets: RichWidgetFacetPrimitive[] = []
		for (const primitive of reqList(viewModel['primitives'], 'rich 3P-widget payload.viewModels.primitives', MAX_WIDGET_FACETS)) {
			facets.push(...parseWidgetPrimitiveJson(primitive, 'rich 3P-widget payload primitive'))
		}

		if (layout === 'single') {
			primitives.push(...facets)
		} else {
			primitives.push({ kind: 'widgetLayout', layout, items: facets })
		}
	}

	return primitives
}

// ---- compile ----------------------------------------------------------------------

/**
 * Validates the whole primitive list and compiles the encodable part.
 * Text primitives become the rich shape's text sub-messages in caller
 * order (first text is the primary sub-message, the rest follow it);
 * every other validated primitive is reported in `deferred`.
 */
export const compileRichMessage = (primitives: readonly RichPrimitive[]): CompiledRichMessage => {
	const raw: unknown = primitives
	if (hasDefinitiveRefusal(raw)) {
		fail('rich-invalid-primitives', 'a rich primitive list carrying definitive failure fields cannot be compiled', {
			count: isArrayValue(raw) ? raw.length : -1
		})
	}

	if (!isArrayValue(raw) || raw.length === 0) {
		fail('rich-invalid-primitives', `a rich message needs 1..${MAX_RICH_PRIMITIVES} primitives`, {
			count: isArrayValue(raw) ? raw.length : -1
		})
	}

	// HB-1004 addendum 34: snapshot the elements once (bounded
	// by the cap) — a Proxy length answered the cap check with 1
	// and the index loop with 100.
	const list: unknown[] = []
	for (const entry of raw as unknown[]) {
		list.push(entry)
		if (list.length > MAX_RICH_PRIMITIVES) {
			fail('rich-invalid-primitives', `a rich message needs 1..${MAX_RICH_PRIMITIVES} primitives`, {
				count: list.length
			})
		}
	}

	const texts: string[] = []
	const deferred: RichDeferred[] = []
	// HB-1066 addendum 1: widget facets group into view
	// models — consecutive facets form one single-layout
	// widget; a widgetLayout primitive carries its own
	// layout. Any other primitive closes the open group.
	const widgetViewModels: { layout: RichWidgetLayout; facets: RichWidgetFacetPrimitive[] }[] = []
	let openWidgetFacets: RichWidgetFacetPrimitive[] = []
	const closeWidgetGroup = (): void => {
		if (openWidgetFacets.length > 0) {
			widgetViewModels.push({ layout: 'single', facets: openWidgetFacets })
			openWidgetFacets = []
		}
	}
	for (let index = 0; index < list.length; index += 1) {
		const what = `primitives[${index}]`
		const record = reqRecord(list[index], what)
		if (hasDefinitiveRefusal(record)) {
			fail('rich-invalid-primitive', `${what} carrying definitive failure fields cannot be compiled`, { what })
		}

		const kind = record['kind']
		if (typeof kind !== 'string' || kind.length === 0) {
			fail('rich-invalid-primitive', `${what}.kind must be a non-empty string`, { what })
		}

		if (isWidgetFacetKind(kind as string)) {
			openWidgetFacets.push(validateWidgetFacet(kind as string, record, what))
			if (openWidgetFacets.length > MAX_WIDGET_FACETS) {
				fail('rich-invalid-primitive', `${what} exceeds the ${MAX_WIDGET_FACETS}-facet widget bound`, { what })
			}

			continue
		}

		if (kind === 'widgetLayout') {
			closeWidgetGroup()
			const layout = record['layout']
			if (layout !== 'single' && layout !== 'hscroll' && layout !== 'actionRow') {
				fail('rich-invalid-primitive', `${what}.layout must be single, hscroll, or actionRow`, { what })
			}

			const facets: RichWidgetFacetPrimitive[] = []
			for (const item of reqList(record['items'], `${what}.items`, MAX_WIDGET_FACETS)) {
				const itemRecord = reqRecord(item, `${what}.items entry`)
				const itemKindRaw = itemRecord['kind']
				if (typeof itemKindRaw !== 'string' || !isWidgetFacetKind(itemKindRaw)) {
					fail('rich-invalid-primitive', `${what}.items entries must be widget facets`, { what })
				}

				facets.push(validateWidgetFacet(itemKindRaw as string, itemRecord, `${what}.items`))
			}

			widgetViewModels.push({ layout: layout as RichWidgetLayout, facets })
			continue
		}

		closeWidgetGroup()
		if (kind === 'text') {
			const text = reqText(record['text'], `${what}.text`)
			const citations = record['citations']
			const entities = record['entities']
			validateCitations(citations, text.length, `${what}.citations`)
			validateEntities(entities, text.length, `${what}.entities`)
			texts.push(text)
			if (isArrayValue(citations) && citations.length > 0) {
				deferred.push({ index, kind: 'citation', reason: DEFERRED_REASON })
			}

			if (isArrayValue(entities) && entities.length > 0) {
				deferred.push({ index, kind: 'inlineEntity', reason: DEFERRED_REASON })
			}

			continue
		}

		validateDeferredPrimitive(kind as string, record, what)
		deferred.push({ index, kind: kind as string, reason: DEFERRED_REASON })
	}

	closeWidgetGroup()
	const [first, ...rest] = texts
	if (first === undefined && widgetViewModels.length === 0) {
		fail(
			'rich-no-encodable-primitive',
			'none of the supplied primitives has a recorded wire shape yet; refusing to build an empty rich message',
			{ deferredKinds: deferred.map((entry) => entry.kind) }
		)
	}

	const rich: AiRichInput = { text: (first as string | undefined) ?? '' }
	if (widgetViewModels.length > 0) {
		// The widget payload rides field 3; the text
		// sub-messages state through the authoritative
		// sub-message list (a widget-only message carries
		// one type-only sub-message, the metadata-only
		// shape the encoder records).
		rich.submessages = texts.length > 0 ? texts.map((text) => ({ messageType: 2, messageText: text })) : [{ messageType: 2 }]
		rich.unifiedResponse = { data: buildWidgetDataJson(widgetViewModels) }
	} else if (rest.length > 0) {
		rich.additionalTexts = rest
	}

	return { content: { aiRichResponse: rich }, deferred }
}

/** Compiles and encodes through the shared message-proto encoder: the exact bytes a relay of the same content reproduces. */
export const buildRichMessage = (primitives: readonly RichPrimitive[]): BuiltRichMessage => {
	const compiled = compileRichMessage(primitives)
	return { content: compiled.content, deferred: compiled.deferred, protoBytes: buildMessageProto(compiled.content) }
}

// ---- pending edit via protocol message ----------------------------------------------

/**
 * HB-953 addendum 3: key facets are addresses — the chat in a
 * known chat domain, the participant a user address, both
 * with digit user parts. A ghost domain or the status
 * broadcast used to be encoded into the edit key verbatim.
 */
const isDigitChatKeyAddress = (value: string): boolean => {
	const kind = classifyAddress(value)
	const parsed = parseJid(value)
	return (
		(kind === 'user-pn' || kind === 'user-lid' || kind === 'group' || kind === 'newsletter') &&
		parsed !== undefined &&
		/^\d+$/.test(parsed.user)
	)
}

const isDigitUserKeyAddress = (value: string): boolean => {
	const kind = classifyAddress(value)
	const parsed = parseJid(value)
	return (kind === 'user-pn' || kind === 'user-lid') && parsed !== undefined && /^\d+$/.test(parsed.user)
}

const validateKey = (value: unknown): MessageKeyInput => {
	if (hasDefinitiveRefusal(value)) {
		fail('rich-invalid-key', 'a rich edit target message key carrying definitive failure fields cannot be used')
	}

	if (!isRecord(value)) {
		fail('rich-invalid-key', 'a rich edit needs the target message key as an object')
	}

	const record = value as Record<string, unknown>
	const chat = record['chat']
	const id = record['id']
	// HB-1018 addendum 11: key facets are identifiers — a
	// whitespace-only or whitespace-bearing chat/id/participant
	// is a ghost key, not a target.
	// HB-1018 addendum 36: C0/DEL/C1/bidi/zero-width are not
	// \s, yet a key facet carrying one is the same ghost key.
	if (
		typeof chat !== 'string' ||
		chat.length === 0 ||
		/[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(chat) ||
		!isDigitChatKeyAddress(chat) ||
		typeof id !== 'string' ||
		id.length === 0 ||
		/[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(id)
	) {
		fail('rich-invalid-key', 'a rich edit key needs a chat address in a known domain with a digit user part and a non-empty id without whitespace')
	}

	const key: MessageKeyInput = { chat: chat as string, id: id as string }
	const fromMe = record['fromMe']
	if (fromMe !== undefined) {
		if (typeof fromMe !== 'boolean') {
			fail('rich-invalid-key', 'a rich edit key fromMe must be a boolean when present')
		}

		key.fromMe = fromMe as boolean
	}

	const participant = record['participant']
	if (participant !== undefined) {
		if (typeof participant !== 'string' || participant.length === 0 || /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(participant) || !isDigitUserKeyAddress(participant)) {
			fail('rich-invalid-key', 'a rich edit key participant must be a user address with a digit user part when present')
		}

		key.participant = participant as string
	}

	return key
}

/** Message key layout identical to the one the shared encoder writes for its other keyed shapes (chat 1, fromMe 2, id 3, participant 4). */
const buildKeyBytes = (key: MessageKeyInput): Uint8Array => {
	const writer = new ProtoWriter().stringField(1, key.chat)
	if (key.fromMe !== undefined) {
		writer.boolField(2, key.fromMe)
	}

	writer.stringField(3, key.id)
	if (key.participant !== undefined) {
		writer.stringField(4, key.participant)
	}

	return writer.finish()
}

const parseKeyBytes = (bytes: Uint8Array): MessageKeyInput => {
	const fields = readProtoFields(bytes)
	const decode = (field: number): string | undefined => {
		const entry = fields.find((candidate) => candidate.field === field)
		return entry?.bytes === undefined ? undefined : new TextDecoder().decode(entry.bytes)
	}
	const key: MessageKeyInput = { chat: decode(1) ?? '', id: decode(3) ?? '' }
	const fromMeEntry = fields.find((candidate) => candidate.field === 2)
	if (fromMeEntry?.varint !== undefined) {
		key.fromMe = fromMeEntry.varint !== 0n
	}

	const participant = decode(4)
	if (participant !== undefined) {
		key.participant = participant
	}

	return key
}

/**
 * Wraps the compiled primitives as a pending edit of an already-sent
 * message: a protocol message carrying the target key, the edit type,
 * and the rebuilt rich message embedded whole. The caller sends it
 * after the original message, exactly like the other protocol shapes.
 */
export const buildRichEdit = (keyInput: MessageKeyInput, primitives: readonly RichPrimitive[]): BuiltRichEdit => {
	const key = validateKey(keyInput)
	const compiled = compileRichMessage(primitives)
	const protocol = new ProtoWriter()
		.bytesField(1, buildKeyBytes(key))
		.varintField(2, RICH_EDIT_PROTOCOL_TYPE)
		.bytesField(14, buildMessageProto(compiled.content))
	const protoBytes = new ProtoWriter().bytesField(12, protocol.finish()).finish()
	return { protoBytes, key, content: compiled.content, deferred: compiled.deferred }
}

/** Inverse of buildRichEdit: rejects anything that is not an edit protocol message carrying an embedded message. */
export const parseRichEdit = (bytes: Uint8Array): ParsedRichEdit => {
	if (hasDefinitiveRefusal(bytes)) {
		fail('rich-edit-invalid', 'rich edit bytes carrying definitive failure fields cannot be parsed')
	}

	// HB-1004 addendum 92: judge the intrinsic length — an
	// empty array claiming bytes through a shadowed length
	// passed this gate and died as a generic protobuf failure.
	if (!isBytes(bytes) || intrinsicByteLength(bytes) === 0) {
		fail('rich-edit-invalid', 'a rich edit must be a non-empty Uint8Array of protocol message bytes')
	}

	const outer = readProtoFields(copyIntrinsicBytes(bytes))
	const protocolBytes = outer.find((field) => field.field === 12)?.bytes
	if (protocolBytes === undefined) {
		fail('rich-edit-invalid', 'the message carries no protocol sub-message')
	}

	const protocol = readProtoFields(protocolBytes as Uint8Array)
	const type = protocol.find((field) => field.field === 2)?.varint
	if (type !== BigInt(RICH_EDIT_PROTOCOL_TYPE)) {
		fail('rich-edit-invalid', 'the protocol message is not a message edit', { type: type === undefined ? -1 : Number(type) })
	}

	const keyBytes = protocol.find((field) => field.field === 1)?.bytes
	if (keyBytes === undefined) {
		fail('rich-edit-invalid', 'the edit protocol message carries no target key')
	}

	const editedBytes = protocol.find((field) => field.field === 14)?.bytes
	if (editedBytes === undefined) {
		fail('rich-edit-invalid', 'the edit protocol message carries no edited message')
	}

	// Parse validates exactly what buildRichEdit validates (HB-582,
	// invariant D): the target key must be a real key — the builder
	// rejects an empty chat/id with 'rich-invalid-key', so the parser
	// must not hand one back — and the embedded message must be the
	// rich shape the builder only ever wraps, not arbitrary content.
	const key = validateKey(parseKeyBytes(keyBytes as Uint8Array))
	const content = parseMessageProto(editedBytes as Uint8Array).content
	if (!('aiRichResponse' in content)) {
		fail('rich-edit-invalid', 'the edited message is not a rich message')
	}

	return { key, content }
}
