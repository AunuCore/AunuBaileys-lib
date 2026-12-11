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

const optText = (record: Record<string, unknown>, key: keyof ExternalAdReplyOptions): string | undefined => {
	const value = record[key as string]
	if (value === undefined) {
		return undefined
	}

	// HB-1018 addendum 16: whitespace-only is empty, and a url
	// field carrying whitespace anywhere is no locator.
	if (
		typeof value !== 'string' ||
		value.trim().length === 0 ||
		((key === 'thumbnailUrl' || key === 'sourceUrl') && /\s/.test(value))
	) {
		fail('invalid-external-ad-reply', `externalAdReply.${key as string} must be a non-empty string when present`, { field: key as string })
	}

	return value as string
}

const optBool = (record: Record<string, unknown>, key: keyof ExternalAdReplyOptions): boolean | undefined => {
	const value = record[key as string]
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

	const mediaType = record['mediaType']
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
