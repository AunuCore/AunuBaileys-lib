// External ad reply builder (HB-978) — LOCAL object surface.
//
// Recorded fact this module implements: a builder that takes ad
// reply options (title, body, thumbnailUrl, sourceUrl, mediaType,
// renderLargerThumbnail, showAdAttribution) and returns the plain
// object `{ contextInfo: { externalAdReply: { ...options } } }`.
// That return shape is the recorded builder contract, and it is
// exactly what this module produces — validated at the boundary.
//
// NOT recorded, and therefore NOT invented here: the protobuf field
// numbers of the external ad reply sub-message inside a message
// context. No proto bytes are built from the returned object by
// this module; a host that carries the object into its own context
// construction owns that step until the numbers are recorded (see
// spec/content-catalog.md, entry HB-978).

import { KernelError } from '../kernel/errors.js'

const fail = (code: string, message: string, context?: Record<string, unknown>): never => {
	throw new KernelError(`content/${code}`, message, context)
}

export interface ExternalAdReplyOptions {
	title?: string
	body?: string
	thumbnailUrl?: string
	sourceUrl?: string
	mediaType?: number
	renderLargerThumbnail?: boolean
	showAdAttribution?: boolean
}

export interface ExternalAdReplyContext {
	contextInfo: {
		externalAdReply: ExternalAdReplyOptions
	}
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value)

// fix2408 (HB-982 addendum 261): an options record
// carrying a definitive refusal field — acknowledged:false
// or a present, non-empty error/errors — states its own
// failure; only a record without those fields (or with
// empty ones) is lawful. A throwing accessor is
// unreadable, hence refused, never a raw escape.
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
		if (Boolean(error) && !(Array.isArray(error) && error.length === 0)) {
			return true
		}

		const errors = record['errors']
		return Boolean(errors) && !(Array.isArray(errors) && errors.length === 0)
	} catch {
		return true
	}
}

// HB-1004 addendum 137: a throwing options getter takes the
// structured refusal, never a raw escape.
const hostRead = <T>(read: () => T, key: string): T => {
	try {
		return read()
	} catch {
		return fail('invalid-external-ad-reply', `externalAdReply.${key} could not be read (an accessor threw)`, { field: key })
	}
}

const optText = (record: Record<string, unknown>, key: keyof ExternalAdReplyOptions): string | undefined => {
	const value = hostRead(() => record[key as string], key as string)
	if (value === undefined) {
		return undefined
	}

	// HB-1018 addendum 16: whitespace-only is empty, and a url
	// field carrying whitespace anywhere is no locator.
	// HB-1018 addendum 28: C0/DEL control bytes are not \s, yet
	// a locator carrying one is no locator either.
	// HB-1018 addendum 41: display text refuses the
	// control/C1/bidi/zero-width class too, and locators
	// refuse it alongside whitespace.
	// HB-982 addendum 47: display text and locators are
	// length-capped — a 100.000-char title rode into the built
	// content whole.
	const isLocator = key === 'thumbnailUrl' || key === 'sourceUrl'
	if (
		typeof value !== 'string' ||
		value.length > (isLocator ? 8192 : 65_536) ||
		value.trim().length === 0 ||
		/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(value) ||
		(isLocator && /\s/.test(value))
	) {
		fail('invalid-external-ad-reply', `externalAdReply.${key as string} must be a non-empty string within the length cap when present`, { field: key as string })
	}

	// HB-878 addendum 13: a locator is a URL, not any non-blank
	// string — a javascript:/data:/file: sourceUrl rode into the
	// built card verbatim, and userinfo or a non-default port
	// smuggled a credential-bearing or off-port destination past
	// every check. Only an http(s) URL with no userinfo and the
	// scheme's default port is a locator this builder accepts.
	if (isLocator) {
		let parsed: URL
		try {
			parsed = new URL(value as string)
		} catch {
			return fail('invalid-external-ad-reply', `externalAdReply.${key as string} must be a valid http(s) URL`, { field: key as string })
		}

		if (
			(parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
			parsed.username !== '' ||
			parsed.password !== '' ||
			parsed.port !== ''
		) {
			fail('invalid-external-ad-reply', `externalAdReply.${key as string} must be a valid http(s) URL without userinfo or a non-default port`, { field: key as string })
		}
	}

	return value as string
}

const optBool = (record: Record<string, unknown>, key: keyof ExternalAdReplyOptions): boolean | undefined => {
	const value = hostRead(() => record[key as string], key as string)
	if (value === undefined) {
		return undefined
	}

	if (typeof value !== 'boolean') {
		fail('invalid-external-ad-reply', `externalAdReply.${key as string} must be a boolean when present`, { field: key as string })
	}

	return value as boolean
}

/**
 * Build the recorded ad reply context object from caller options.
 * Only the fields the caller actually supplied are carried — the
 * builder never defaults a field the caller did not ask for — and
 * an options object with no field at all is refused, because an
 * empty ad reply card is a caller bug, not a card.
 */
export const buildExternalAdReplyContext = (options: ExternalAdReplyOptions): ExternalAdReplyContext => {
	if (!isRecord(options)) {
		fail('invalid-external-ad-reply', 'externalAdReply options must be an object')
	}

	// fix2408 (HB-982 addendum 261): lawful options beside
	// a definitive refusal field build no card — the
	// invalid-external-ad-reply verdict error-only options
	// already earn.
	if (hasDefinitiveRefusal(options)) {
		fail('invalid-external-ad-reply', 'externalAdReply options carried a definitive refusal')
	}

	const record = options as Record<string, unknown>
	const adReply: ExternalAdReplyOptions = {}
	const title = optText(record, 'title')
	if (title !== undefined) {
		adReply.title = title
	}

	const body = optText(record, 'body')
	if (body !== undefined) {
		adReply.body = body
	}

	const thumbnailUrl = optText(record, 'thumbnailUrl')
	if (thumbnailUrl !== undefined) {
		adReply.thumbnailUrl = thumbnailUrl
	}

	const sourceUrl = optText(record, 'sourceUrl')
	if (sourceUrl !== undefined) {
		adReply.sourceUrl = sourceUrl
	}

	const mediaType = hostRead(() => record['mediaType'], 'mediaType')
	if (mediaType !== undefined) {
		if (typeof mediaType !== 'number' || !Number.isSafeInteger(mediaType) || mediaType < 0) {
			fail('invalid-external-ad-reply', 'externalAdReply.mediaType must be a non-negative integer when present', { field: 'mediaType' })
		}

		adReply.mediaType = mediaType as number
	}

	const renderLargerThumbnail = optBool(record, 'renderLargerThumbnail')
	if (renderLargerThumbnail !== undefined) {
		adReply.renderLargerThumbnail = renderLargerThumbnail
	}

	const showAdAttribution = optBool(record, 'showAdAttribution')
	if (showAdAttribution !== undefined) {
		adReply.showAdAttribution = showAdAttribution
	}

	if (Object.keys(adReply).length === 0) {
		fail('invalid-external-ad-reply', 'externalAdReply needs at least one of title, body, thumbnailUrl, sourceUrl, mediaType, renderLargerThumbnail, showAdAttribution')
	}

	return { contextInfo: { externalAdReply: adReply } }
}
