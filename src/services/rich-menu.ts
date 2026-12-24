// Rich menu constructor (spec/catalog-fragments/p2-builder.md,
// entry C). Recorded surface: a rich response built from a spec with
// a header (disclaimer flag + disclaimer text + title), a body (title
// plus a list of action button strings) and a link footer (text +
// URL), with an optional header image and carousel cards named in the
// description but given no input shape there.
//
// The menu compiles into the ONE interactive card shape already
// verified in the catalog, through the shared encoder — never a new
// wire shape. Mapping (written in the fragment, as a v3 design
// choice): header.title → headerTitle, body.title → bodyText, each
// body button string → one reply button following the catalog pattern
// (name `cta`, paramsJson {"id": "<the button string itself>"}),
// footer.text → footerText. Facets with no recorded wire home —
// disclaimer flag/text, the footer's open-URL behaviour, the header
// image, in-menu carousel cards — are validated, then reported in the
// result's `deferred` list, never encoded with invented fields and
// never dropped silently.

import { classifyAddress } from '../identity/identity.js'
import { parseJid } from '../kernel/codec/jid.js'
import { KernelError } from '../kernel/errors.js'
import { buildMessageProto, type ContentInput, type InteractiveInput } from './message-proto.js'
import type { RichDeferred } from './rich-message.js'
import type { BuilderSender } from './message-builder.js'
import { parseInteropJid } from './interop.js'

const fail = (code: string, message: string, context?: Record<string, unknown>): never => {
	throw new KernelError(`content/${code}`, message, context)
}

/** Bounded collections (invariant A). */
export const MAX_RICH_MENU_BUTTONS = 32
export const MAX_RICH_MENU_CARDS = 32

const MAX_RICH_MENU_TEXT_LENGTH = 65536

const DEFERRED_REASON =
	'this facet is recorded in the rich menu description but no wire shape for it is recorded in spec/content-catalog.md; encoding it would require inventing wire fields'

export interface RichMenuHeader {
	disclaimer?: boolean
	disclaimerText?: string
	title?: string
	/** Optional header image URL. Recorded by name only — no wire shape is recorded for it, so it is validated and reported deferred, never encoded. */
	imageUrl?: string
}

export interface RichMenuBody {
	title: string
	buttons: string[]
}

export interface RichMenuFooter {
	text: string
	url: string
}

/**
 * One in-menu carousel card entry. Only the facet's presence is
 * recorded — its field layout is not — so an entry is validated as a
 * record and reported deferred whole, never encoded.
 */
export type RichMenuCardSpec = Record<string, unknown>

/** The recorded rich menu spec shape. */
export interface RichMenuSpec {
	header?: RichMenuHeader
	body: RichMenuBody
	footer?: RichMenuFooter
	/** In-menu carousel cards. Recorded by name only; every entry is validated and reported deferred. */
	cards?: RichMenuCardSpec[]
}

export interface BuiltRichMenu {
	content: ContentInput
	protoBytes: Uint8Array
	deferred: RichDeferred[]
}

// ---- input guards -----------------------------------------------------------------

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value)

// fix2135 (HB-676 addendum 254): a record ack carrying a
// definitive refusal field — acknowledged:false or a
// present, non-empty error — is the same "not sent" verdict
// false/null already were; only a void ack or a record
// without those fields is lawful. A throwing accessor is
// unreadable, hence refused, never a raw escape.
const isRefusedAck = (ack: unknown): boolean => {
	if (ack === undefined) {
		return false
	}

	try {
		if (!isRecord(ack)) {
			return true
		}

		if (ack['acknowledged'] === false) {
			return true
		}

		const error = ack['error']
		return Boolean(error) && !(Array.isArray(error) && error.length === 0)
	} catch {
		return true
	}
}

// fix2433/fix2434 (HB-982 addendum 263, HB-975 addendum
// 119): the same definitive-field judgement isRefusedAck
// applies to acks, over lawful material — a spec layer, a
// sender or a send slot carrying acknowledged:false or a
// present, non-empty error states its own failure, so the
// material beside it must not build or send as success.
// Unlike the ack judgement, an array is lawful material
// here, so only the fields judge; a callable carrier is
// judged like any other material, and a throwing accessor
// is unreadable, hence refused.
const hasDefinitiveFailureFields = (value: unknown): boolean => {
	if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
		return false
	}

	try {
		const record = value as Record<string, unknown>
		if (record['acknowledged'] === false) {
			return true
		}

		const error = record['error']
		return Boolean(error) && !(Array.isArray(error) && error.length === 0)
	} catch {
		return true
	}
}

const reqRecord = (value: unknown, what: string): Record<string, unknown> => {
	if (!isRecord(value)) {
		fail('rich-menu-invalid-spec', `${what} must be an object`, { what })
	}

	return value as Record<string, unknown>
}

// fix2433: one spec layer under the definitive-field
// judgement — every layer takes the invalid-spec verdict
// an error-only layer already earns.
const rejectDefinitiveSpecLayer = (value: unknown, what: string): void => {
	if (hasDefinitiveFailureFields(value)) {
		fail('rich-menu-invalid-spec', `${what} carrying definitive failure fields cannot be built`, { what })
	}
}

const reqText = (value: unknown, what: string): string => {
	// HB-1018 addendum 41: blank text names nothing, and the
	// control/C1/bidi/zero-width class is not display content.
	if (typeof value !== 'string' || value.trim().length === 0 || /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(value) || value.length > MAX_RICH_MENU_TEXT_LENGTH) {
		fail('rich-menu-invalid-spec', `${what} must be a non-empty string`, { what })
	}

	return value as string
}

const optText = (value: unknown, what: string): string | undefined =>
	value === undefined ? undefined : reqText(value, what)

/**
 * HB-953 addendum 4: a send target is an address in a known
 * chat domain with a digit user part (the HB-953 addendum 3
 * rule at the builder/native-flow sites) — the status
 * broadcast, a ghost domain, a non-digit user, or an
 * empty-user address used to pass the '@' check here and
 * reach the sender port verbatim.
 */
const isCappedDigitSegment = (segment: string): boolean =>
	/^\d+$/.test(segment) && /^(?:0|[1-9][0-9]{0,31})$/.test(segment.replace(/^0+(?=\d)/, ''))

const isNonZeroDigitSegment = (segment: string): boolean =>
	isCappedDigitSegment(segment) && segment.replace(/^0+(?=\d)/, '') !== '0'

const deviceIndexOf = (jid: string): number | undefined => {
	const at = jid.lastIndexOf('@')
	const userPart = at > 0 ? jid.slice(0, at) : jid
	const colon = userPart.lastIndexOf(':')
	if (colon <= 0) {
		return 0
	}

	const deviceText = userPart.slice(colon + 1)
	if (!/^\d+$/.test(deviceText)) {
		return undefined
	}

	const device = Number(deviceText)
	return Number.isSafeInteger(device) && device <= 255 ? device : undefined
}

// fix1942 (HB-858 addendum 30): this copy mirrors the send
// path's digit-chat binding whole — capped non-zero segments,
// the keyable device verdict, dash groups, newsletter device
// 0, and the server-bound interop arm. The bare digit test it
// replaces waved ghosts through (user 0, 40-digit users,
// :999 devices, newsletter :5) and refused lawful dash-group
// and interop targets the send path accepts.
const isDigitChatTarget = (value: string): boolean => {
	const interop = parseInteropJid(value)
	if (
		interop !== undefined &&
		(interop.server === 'interop' ||
			interop.server === 's.whatsapp.net' ||
			interop.server === 'hosted' ||
			interop.server === 'lid' ||
			interop.server === 'hosted.lid')
	) {
		return isNonZeroDigitSegment(interop.user)
	}

	const parsed = parseJid(value)
	if (parsed === undefined) {
		return false
	}

	switch (classifyAddress(value)) {
		case 'user-pn':
		case 'user-lid':
			return isNonZeroDigitSegment(parsed.user) && deviceIndexOf(value) !== undefined
		case 'newsletter':
			return isNonZeroDigitSegment(parsed.user) && deviceIndexOf(value) === 0
		case 'group': {
			const segments = parsed.user.split('-')
			return segments.length <= 2 && segments.every(isNonZeroDigitSegment) && deviceIndexOf(value) === 0
		}

		default:
			return false
	}
}

const reqSendTarget = (jid: unknown): string => {
	if (typeof jid !== 'string' || jid.length === 0 || /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(jid) || !jid.includes('@') || !isDigitChatTarget(jid)) {
		fail('rich-menu-invalid-spec', 'send target must be a chat address in a known domain with a digit user part', { what: 'jid' })
	}

	return jid as string
}

const reqUrl = (value: unknown, what: string): string => {
	const url = reqText(value, what)
	let parsed: URL
	try {
		parsed = new URL(url)
	} catch {
		return fail('rich-menu-invalid-spec', `${what} must be a valid http(s) URL`, { what })
	}

	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
		fail('rich-menu-invalid-spec', `${what} must be a valid http(s) URL`, { what })
	}

	// HB-878 addendum 13: the scheme allowlist alone let a
	// credential-bearing userinfo or a non-default port ride
	// into the footer/image locator verbatim.
	if (parsed.username !== '' || parsed.password !== '' || parsed.port !== '') {
		fail('rich-menu-invalid-spec', `${what} must be a valid http(s) URL without userinfo or a non-default port`, { what })
	}

	return url
}

// ---- compile -------------------------------------------------------------------------

/** Validates the whole spec and compiles it into the interactive card shape. */
export const buildRichMenu = (specInput: RichMenuSpec): BuiltRichMenu => {
	rejectDefinitiveSpecLayer(specInput, 'spec')
	const spec = reqRecord(specInput as unknown, 'spec')
	const deferred: RichDeferred[] = []
	const interactive: InteractiveInput = {}

	const headerRaw = spec['header']
	if (headerRaw !== undefined) {
		rejectDefinitiveSpecLayer(headerRaw, 'header')
		const header = reqRecord(headerRaw, 'header')
		const disclaimer = header['disclaimer']
		if (disclaimer !== undefined && typeof disclaimer !== 'boolean') {
			fail('rich-menu-invalid-spec', 'header.disclaimer must be a boolean when present', { what: 'header.disclaimer' })
		}

		const disclaimerText = optText(header['disclaimerText'], 'header.disclaimerText')
		if (disclaimer !== undefined || disclaimerText !== undefined) {
			deferred.push({ index: -1, kind: 'headerDisclaimer', reason: DEFERRED_REASON })
		}

		const title = optText(header['title'], 'header.title')
		if (title !== undefined) {
			interactive.headerTitle = title
		}

		const imageUrl = header['imageUrl']
		if (imageUrl !== undefined) {
			reqUrl(imageUrl, 'header.imageUrl')
			deferred.push({ index: -1, kind: 'headerImage', reason: DEFERRED_REASON })
		}
	}

	rejectDefinitiveSpecLayer(spec['body'], 'body')
	const body = reqRecord(spec['body'], 'body')
	interactive.bodyText = reqText(body['title'], 'body.title')
	const buttonsRaw = body['buttons']
	rejectDefinitiveSpecLayer(buttonsRaw, 'body.buttons')
	if (!Array.isArray(buttonsRaw) || buttonsRaw.length === 0) {
		fail('rich-menu-invalid-spec', `body.buttons must be an array of 1..${MAX_RICH_MENU_BUTTONS} strings`, { what: 'body.buttons' })
	}

	// HB-1004 addendum 41: snapshot the elements once (bounded
	// by the cap) — a Proxy length answered the cap check with 1
	// and the map with 100.
	const buttonsSnapshot: unknown[] = []
	for (const entry of buttonsRaw as unknown[]) {
		buttonsSnapshot.push(entry)
		if (buttonsSnapshot.length > MAX_RICH_MENU_BUTTONS) {
			fail('rich-menu-invalid-spec', `body.buttons must be an array of 1..${MAX_RICH_MENU_BUTTONS} strings`, { what: 'body.buttons' })
		}
	}

	interactive.buttons = buttonsSnapshot.map((entry) => {
		const label = reqText(entry, 'body.buttons[]')
		return { name: 'cta', paramsJson: JSON.stringify({ id: label }) }
	})

	const footerRaw = spec['footer']
	if (footerRaw !== undefined) {
		rejectDefinitiveSpecLayer(footerRaw, 'footer')
		const footer = reqRecord(footerRaw, 'footer')
		interactive.footerText = reqText(footer['text'], 'footer.text')
		reqUrl(footer['url'], 'footer.url')
		// The footer text rides the card footer; the open-URL behaviour
		// has no recorded wire shape and is reported, not invented.
		deferred.push({ index: -1, kind: 'footerUrl', reason: DEFERRED_REASON })
	}

	const cardsRaw = spec['cards']
	if (cardsRaw !== undefined) {
		rejectDefinitiveSpecLayer(cardsRaw, 'cards')
		if (!Array.isArray(cardsRaw)) {
			fail('rich-menu-invalid-spec', `cards must be an array of at most ${MAX_RICH_MENU_CARDS} card records`, { what: 'cards' })
		}

		const cardsSnapshot: unknown[] = []
		for (const entry of cardsRaw as unknown[]) {
			cardsSnapshot.push(entry)
			if (cardsSnapshot.length > MAX_RICH_MENU_CARDS) {
				fail('rich-menu-invalid-spec', `cards must be an array of at most ${MAX_RICH_MENU_CARDS} card records`, { what: 'cards' })
			}
		}

		// In-menu carousel cards are recorded by name only: each entry
		// is validated as a record and reported deferred with its
		// index — accepted-then-ignored would be a silent drop.
		cardsSnapshot.forEach((entry, index) => {
			rejectDefinitiveSpecLayer(entry, `cards[${index}]`)
			reqRecord(entry, `cards[${index}]`)
			deferred.push({ index, kind: 'carouselCard', reason: DEFERRED_REASON })
		})
	}

	const content: ContentInput = { interactive }
	return { content, protoBytes: buildMessageProto(content), deferred }
}

/** Fluent constructor over buildRichMenu, for callers that prefer assembling the spec step by step. */
export class RichMenuBuilder {
	private header?: RichMenuHeader
	private body?: RichMenuBody
	private footer?: RichMenuFooter
	private cards?: RichMenuCardSpec[]

	constructor(private readonly sender?: BuilderSender) {}

	setHeader(header: RichMenuHeader): this {
		this.header = header
		return this
	}

	setBody(body: RichMenuBody): this {
		this.body = body
		return this
	}

	setFooter(footer: RichMenuFooter): this {
		this.footer = footer
		return this
	}

	setCards(cards: RichMenuCardSpec[]): this {
		this.cards = cards
		return this
	}

	build(): BuiltRichMenu {
		if (this.body === undefined) {
			fail('rich-menu-invalid-spec', 'a rich menu needs a body (setBody) before it can be built', { what: 'body' })
		}

		const spec: RichMenuSpec = { body: this.body as RichMenuBody }
		if (this.header !== undefined) {
			spec.header = this.header
		}

		if (this.footer !== undefined) {
			spec.footer = this.footer
		}

		if (this.cards !== undefined) {
			spec.cards = this.cards
		}

		return buildRichMenu(spec)
	}

	async send(jid: string): Promise<unknown> {
		reqSendTarget(jid)

		if (this.sender === undefined) {
			return fail(
				'rich-menu-no-sender',
				'this rich menu builder was created without a sender port; call build() and deliver the content yourself'
			)
		}

		// HB-843: a malformed sender port is refused structurally
		// too (mirrors sendVia in message-builder): a null sender,
		// or one without a send() method, would otherwise throw a
		// raw TypeError out of send().
		if (typeof this.sender !== 'object' || this.sender === null) {
			return fail('rich-menu-invalid-sender', 'this rich menu builder was created with a sender port that has no send() method')
		}

		// HB-1004 addendum 64: pin sender.send from one read.
		let send: BuilderSender['send']
		try {
			send = this.sender.send
		} catch {
			return fail('rich-menu-invalid-sender', 'this rich menu builder was created with a sender port that has no send() method')
		}

		if (typeof send !== 'function') {
			return fail('rich-menu-invalid-sender', 'this rich menu builder was created with a sender port that has no send() method')
		}

		// fix2434: a sender or send slot carrying definitive
		// failure fields is a foundation declared failed —
		// refused before anything is built or sent, with the
		// invalid-sender verdict an error-only sender earns.
		if (hasDefinitiveFailureFields(this.sender) || hasDefinitiveFailureFields(send)) {
			return fail('rich-menu-invalid-sender', 'this rich menu builder was created with a sender port carrying definitive failure fields')
		}

		const built = this.build()
		const ack: unknown = await send.call(this.sender, jid, built.content)
		// HB-676 addendum 201 (fix1964): the builder send arm
		// judges the sender ack like sendRichMenu below — a
		// primitive/array ack (false/null included) is the
		// sender's definitive "not sent" verdict, not a
		// delivered menu; a void or object ack stays lawful.
		// fix2135 (HB-676 addendum 254): a definitive-refusal
		// record is refused too, never echoed to the caller
		// as the send result.
		if (isRefusedAck(ack)) {
			fail('rich-menu-send-failed', 'the rich menu sender refused the send')
		}
		return ack
	}
}

/** One-call recorded surface shape: build a rich menu from a spec and deliver it through a sender port. */
export const sendRichMenu = async (sender: BuilderSender, jid: string, spec: RichMenuSpec): Promise<BuiltRichMenu> => {
	// HB-844: the sender port is validated at the boundary
	// (mirrors sendVia in message-builder) — a missing or
	// malformed sender used to throw a raw TypeError at the send
	// call below.
	if (sender === undefined) {
		fail('rich-menu-no-sender', 'sendRichMenu requires a sender port; build the menu and deliver the content yourself')
	}

	if (typeof sender !== 'object' || sender === null) {
		fail('rich-menu-invalid-sender', 'sendRichMenu requires a sender port with a send() method')
	}

	let send: BuilderSender['send']
	try {
		send = sender.send
	} catch {
		return fail('rich-menu-invalid-sender', 'sendRichMenu requires a sender port with a send() method')
	}

	if (typeof send !== 'function') {
		fail('rich-menu-invalid-sender', 'sendRichMenu requires a sender port with a send() method')
	}

	// fix2434: the same definitive-field judgement on the
	// one-call surface, before the menu is built or sent.
	if (hasDefinitiveFailureFields(sender) || hasDefinitiveFailureFields(send)) {
		fail('rich-menu-invalid-sender', 'sendRichMenu sender port carrying definitive failure fields cannot be used')
	}

	const built = buildRichMenu(spec)
	reqSendTarget(jid)

	const ack: unknown = await send.call(sender, jid, built.content)
	// HB-676 addendum 192 (fix1919): a false/null ack is
	// the sender's definitive "not sent" verdict —
	// discarding it resolved the built menu as delivered.
	// It refuses structured so the host can retry; a void
	// or object ack stays lawful.
	// HB-676 addendum 226 (fix2025): every other
	// primitive/array ack is the same refusal.
	// fix2135 (HB-676 addendum 254): a definitive-refusal
	// record (acknowledged:false or a non-empty error) too.
	if (isRefusedAck(ack)) {
		fail('rich-menu-send-failed', 'the rich menu sender refused the send')
	}

	return built
}
