// Status/music stickers and the music host allowlist (D-1481-E).
//
// Recorded facts (spec fragment spec/catalog-fragments/p2-stickers.md,
// written before this code): the constructor names buildMusicMessage,
// musicSticker, channelSticker, link/location/messageSticker, and an
// isMusicHostAllowed host-allowlist check exist on the recorded
// surface. NOT recorded: any carrier field, sub-message layout, cap,
// or vector for the constructors, and the CONTENTS of the default
// host allowlist.
//
// Consequences, per constructor, individually:
//   - caller input is validated at the boundary with structured
//     errors (bounded text, sanitized numbers, complete message keys,
//     earth-range coordinates), then the constructor refuses with
//     'content/sticker-constructor-deferred' naming that one
//     constructor — no bytes are ever produced from invented fields;
//   - the allowlist check itself is pure local logic and IS built:
//     the url is parsed first and only the parsed hostname is matched
//     (the parseMediaHost discipline from services/media.ts). The
//     default allowlist contents are unrecorded, so the check is
//     fail-closed: without a caller-supplied allowlist no host passes.

import { classifyAddress } from '../identity/identity.js'
import { parseJid } from '../kernel/codec/jid.js'
import { KernelError, safeStringify } from '../kernel/errors.js'
import { sliceWellFormed } from '../kernel/safe-render.js'
import { parseInteropJid } from './interop.js'
import { isDigitUserAddress, type MessageKeyInput } from './message-proto.js'

// ---- errors and bounds -------------------------------------------------------

const fail = (code: string, message: string, context?: Record<string, unknown>): never => {
	throw new KernelError(`content/${code}`, message, context)
}

export const STICKER_CONSTRUCTOR_DEFERRED_REASON =
	'wire shape not recorded in recon-1481 (family D-1481-E); encoding would require inventing wire fields'

export const MUSIC_ALLOWLIST_DEFERRED_REASON =
	'default music host allowlist contents not recorded in recon-1481 (family D-1481-E); the check is fail-closed without a caller-supplied allowlist'

const MAX_STICKER_TEXT_LENGTH = 65536
/** Bounded collections (invariant A): a caller-supplied allowlist carries an explicit cap like every other list in the tree. */
export const MAX_MUSIC_ALLOWED_HOSTS = 64

// ---- deferred registry ---------------------------------------------------------

export type StickerConstructorKind = 'music-message' | 'music-sticker' | 'channel-sticker' | 'link-sticker' | 'location-sticker' | 'message-sticker'

export interface DeferredStickerConstructor {
	kind: StickerConstructorKind
	status: 'deferred'
	reason: string
}

const STICKER_CONSTRUCTOR_KINDS: readonly StickerConstructorKind[] = [
	'music-message',
	'music-sticker',
	'channel-sticker',
	'link-sticker',
	'location-sticker',
	'message-sticker'
]

/** Every deferred constructor in this family, one entry per constructor — never lumped into a single family-wide entry. */
export const listDeferredStickerConstructors = (): DeferredStickerConstructor[] =>
	STICKER_CONSTRUCTOR_KINDS.map((kind) => ({ kind, status: 'deferred', reason: STICKER_CONSTRUCTOR_DEFERRED_REASON }))

export const isDeferredStickerConstructor = (kind: string): boolean => (STICKER_CONSTRUCTOR_KINDS as readonly string[]).includes(kind)

const deferred = (kind: StickerConstructorKind): never => {
	return fail('sticker-constructor-deferred', `the "${kind}" constructor is deferred: ${STICKER_CONSTRUCTOR_DEFERRED_REASON}`, {
		constructor: kind,
		reason: STICKER_CONSTRUCTOR_DEFERRED_REASON
	})
}

// ---- input guards ----------------------------------------------------------------

// HB-1004 addenda 217/236: the shape probes themselves throw
// on a revoked proxy — a value that cannot answer its own
// shape is simply not that shape, so the caller's structured
// verdict speaks instead of the raw TypeError.
const isArrayValue = (value: unknown): value is unknown[] => {
	try {
		return Array.isArray(value)
	} catch {
		return false
	}
}

// fix2342 (HB-878 addendum 45): a record or array carrying
// a definitive refusal field — acknowledged:false or a
// present, non-empty error/errors — states its own
// failure, so lawful material riding beside it must not
// be read as success. A throwing accessor is unreadable,
// hence refused, never a raw escape.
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

const isKernelError = (value: unknown): value is KernelError => {
	try {
		return value instanceof KernelError
	} catch {
		return false
	}
}

const isRecord = (value: unknown): value is Record<string, unknown> => {
	// HB-1004 addendum 175: Array.isArray on a revoked
	// proxy throws — an unreadable value is not a record.
	try {
		return typeof value === 'object' && value !== null && !Array.isArray(value)
	} catch {
		return false
	}
}

// HB-1004 addendum 137: a throwing input getter takes the
// structured sticker refusal, never a raw escape.
const field = (record: Record<string, unknown>, key: string, kind: StickerConstructorKind, what: string): unknown => {
	try {
		return record[key]
	} catch {
		return fail('sticker-invalid-input', `${what} could not be read (an accessor threw)`, { constructor: kind, what })
	}
}

const reqRecord = (value: unknown, kind: StickerConstructorKind, what: string): Record<string, unknown> => {
	if (!isRecord(value)) {
		fail('sticker-invalid-input', `${what} must be an object`, { constructor: kind, what })
	}

	return value as Record<string, unknown>
}

// HB-1018 addendum 25: C0/DEL controls are not whitespace, so a
// trim check alone let them ride into identifiers, locators and
// text fields verbatim. Identifier/locator fields additionally
// carry no whitespace; display text keeps its spaces.
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/
const CONTROL_OR_SPACE = /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/

const reqText = (value: unknown, kind: StickerConstructorKind, what: string, identifier = false): string => {
	if (typeof value !== 'string') {
		fail('sticker-invalid-input', `${what} must be a non-empty string`, { constructor: kind, what })
	}

	// HB-982 addendum 125: the length cap is judged
	// before the trim/control scans — a 32 MiB string
	// used to pay both scans whole ahead of its cap
	// verdict.
	if ((value as string).length > MAX_STICKER_TEXT_LENGTH) {
		fail('sticker-invalid-input', `${what} exceeds the ${MAX_STICKER_TEXT_LENGTH}-character cap`, {
			constructor: kind,
			what,
			length: (value as string).length
		})
	}

	// HB-1018 addendum 15: whitespace-only is empty, so a blank
	// input earns invalid-input instead of the deferred verdict.
	if (
		(value as string).trim().length === 0 ||
		CONTROL.test(value as string) ||
		(identifier && CONTROL_OR_SPACE.test(value as string))
	) {
		fail('sticker-invalid-input', `${what} must be a non-empty string`, { constructor: kind, what })
	}

	return value as string
}

const optText = (value: unknown, kind: StickerConstructorKind, what: string): void => {
	if (value === undefined) {
		return
	}

	reqText(value, kind, what)
}

const optNonNegativeInt = (value: unknown, kind: StickerConstructorKind, what: string): void => {
	if (value === undefined) {
		return
	}

	if (typeof value !== 'number' || !Number.isSafeInteger(value) || (value as number) < 0) {
		fail('sticker-invalid-input', `${what} must be a finite non-negative safe integer when present`, { constructor: kind, what })
	}
}

const reqCoordinate = (value: unknown, kind: StickerConstructorKind, what: string, min: number, max: number): void => {
	if (typeof value !== 'number' || !Number.isFinite(value) || (value as number) < min || (value as number) > max) {
		fail('sticker-invalid-input', `${what} must be a finite number in ${min}..${max}`, { constructor: kind, what })
	}
}

// HB-858 addendum 10: a key target binds like the other
// sticker surfaces bind theirs — a recorded chat domain
// with a digit user part (group ids may carry the
// creator-timestamp pair; the one named broadcast is
// `status`), the recorded interop form through its own
// parse. A ghost chat used to earn the deferred verdict
// reserved for well-formed targets.
const isDigitChatAddress = (value: string): boolean => {
	const interop = parseInteropJid(value)
	if (interop !== undefined) {
		return /^\d+$/.test(interop.user)
	}

	const parsed = parseJid(value)
	if (parsed === undefined) {
		return false
	}

	switch (classifyAddress(value)) {
		case 'user-pn':
		case 'user-lid':
		case 'newsletter':
			return /^\d+$/.test(parsed.user)
		case 'group':
			return /^\d+(-\d+)?$/.test(parsed.user)
		case 'broadcast':
			return parsed.user === 'status' || /^\d+$/.test(parsed.user)
		default:
			return false
	}
}

const isDigitAuthorAddress = (value: string): boolean => {
	if (isDigitUserAddress(value)) {
		return true
	}

	const interop = parseInteropJid(value)
	return interop !== undefined && /^\d+$/.test(interop.user)
}

const reqMessageKey = (value: unknown, kind: StickerConstructorKind, what: string): void => {
	const record = reqRecord(value, kind, what)
	// HB-1004 addendum 68: pin every field exactly once —
	// re-reading chat/id/participant for each check let a getter
	// answer a clean identifier first and a control-bearing one
	// (HB-1018 addendum 25) at the next read.
	const chat = field(record, 'chat', kind, `${what}.chat`)
	const id = field(record, 'id', kind, `${what}.id`)
	const fromMe = field(record, 'fromMe', kind, `${what}.fromMe`)
	const participant = field(record, 'participant', kind, `${what}.participant`)
	const isIdentifier = (field: unknown): boolean =>
		typeof field === 'string' && field.length > 0 && !CONTROL_OR_SPACE.test(field)
	if (!isIdentifier(chat) || (chat as string).length > 256 || !isDigitChatAddress(chat as string)) {
		fail('sticker-invalid-input', `${what}.chat must name a recorded chat address`, { constructor: kind, what })
	}

	if (!isIdentifier(id) || (id as string).length > 1024) {
		fail('sticker-invalid-input', `${what} needs a complete key: non-empty chat and id strings`, { constructor: kind, what })
	}

	if (fromMe !== undefined && typeof fromMe !== 'boolean') {
		fail('sticker-invalid-input', `${what}.fromMe must be a boolean when present`, { constructor: kind, what })
	}

	if (participant !== undefined && (!isIdentifier(participant) || (participant as string).length > 256 || !isDigitAuthorAddress(participant as string))) {
		fail('sticker-invalid-input', `${what}.participant must name a user address when present`, { constructor: kind, what })
	}
}

// ---- music host allowlist ----------------------------------------------------------

/**
 * Parse a bare allowlist hostname entry exactly the way the media
 * layer parses a caller-supplied host: build the URL first and
 * require the parsed hostname to be the input itself, so an entry
 * carrying URL metacharacters ('#', '@', a port, a path) is rejected
 * instead of being string-matched as a hostname it is not.
 */
const parseAllowlistHost = (raw: unknown): string => {
	// HB-982 addendum 74: a hostname is at most 253 characters
	// — the media layer's parseMediaHost already refuses past
	// it, but this allowlist parse accepted a 313-char entry.
	if (typeof raw !== 'string' || raw.length === 0 || raw.length > 253) {
		// HB-982 addendum 180: the rejected host echoes
		// capped — a 100k-char entry rode whole into
		// the context.
		fail('music-invalid-allowlist', 'allowlist entries must be plain hostnames', {
			host: sliceWellFormed(safeStringify(raw), 512)
		})
	}

	let parsed: URL
	try {
		parsed = new URL(`https://${raw}`)
	} catch {
		return fail('music-invalid-allowlist', 'allowlist entries must be plain hostnames', { host: raw as string })
	}

	// HB-878 addendum 20: a trailing dot names the same
	// host — 'example.test.' canonicalises to
	// 'example.test' on both sides of the comparison, so
	// the entry and the url host it must match agree.
	const canonicalHost = parsed.hostname.endsWith('.') ? parsed.hostname.slice(0, -1) : parsed.hostname
	const canonicalRaw = (raw as string).toLowerCase().replace(/\.$/, '')
	if (
		canonicalHost !== canonicalRaw ||
		canonicalHost.length === 0 ||
		parsed.username.length > 0 ||
		parsed.password.length > 0 ||
		parsed.port.length > 0 ||
		parsed.search.length > 0 ||
		parsed.hash.length > 0 ||
		parsed.pathname !== '/'
	) {
		fail('music-invalid-allowlist', 'allowlist entries must be plain hostnames without URL metacharacters', { host: raw as string })
	}

	return canonicalHost
}

/** Validate and normalise a caller-supplied allowlist: 1..MAX entries of plain hostnames, deduplicated. */
export const buildMusicAllowlist = (hosts: readonly string[]): readonly string[] => {
	// HB-1004 addendum 175: Array.isArray on a revoked
	// proxy throws — the shape check itself is guarded.
	let hostsIsArray = false
	try {
		hostsIsArray = Array.isArray(hosts)
	} catch {
		return fail('music-invalid-allowlist', 'a music allowlist could not be read', { count: -1 })
	}

	if (!hostsIsArray) {
		fail('music-invalid-allowlist', `a music allowlist must hold 1..${MAX_MUSIC_ALLOWED_HOSTS} hostnames`, { count: -1 })
	}

	// fix2342 (HB-878 addendum 45): an allowlist array
	// carrying a definitive refusal field states its own
	// failure — its lawful entries must not allow a host,
	// the music-invalid-allowlist verdict an error-only
	// list already earns.
	if (hasDefinitiveRefusal(hosts)) {
		fail('music-invalid-allowlist', 'a music allowlist carried a definitive refusal', { count: -1 })
	}

	// HB-1004 addendum 171: the length pin and the walk
	// below are guarded — a Proxy allowlist whose length
	// read or iteration throws escaped raw from this
	// builder (only the isMusicHostAllowed caller caught
	// it). An unreadable list takes the allowlist verdict.
	let rawLength: number
	try {
		rawLength = hosts.length
	} catch {
		return fail('music-invalid-allowlist', 'a music allowlist could not be read', { count: -1 })
	}

	if (rawLength > MAX_MUSIC_ALLOWED_HOSTS * 64) {
		fail('music-invalid-allowlist', `a music allowlist must hold 1..${MAX_MUSIC_ALLOWED_HOSTS} hostnames`, { count: rawLength })
	}

	// HB-982 addendum 63: normalisation and dedupe run during
	// the walk and the cap counts unique parsed hostnames —
	// capping the raw length first refused 65 copies of one
	// host although the allowlist holds one. A separate
	// examined budget keeps a lying iterator bounded (HB-982
	// addendum 18 / HB-1004 addendum 45: the walk, not a
	// pinned length, is what the cap binds, and the list is
	// never spread whole).
	const seen = new Set<string>()
	let examined = 0
	try {
		for (const entry of hosts as unknown[]) {
			examined++
			if (examined > MAX_MUSIC_ALLOWED_HOSTS * 64) {
				fail('music-invalid-allowlist', `a music allowlist must hold 1..${MAX_MUSIC_ALLOWED_HOSTS} hostnames`, { count: examined })
			}

			const host = parseAllowlistHost(entry)
			if (seen.has(host)) {
				continue
			}

			if (seen.size >= MAX_MUSIC_ALLOWED_HOSTS) {
				fail('music-invalid-allowlist', `a music allowlist must hold 1..${MAX_MUSIC_ALLOWED_HOSTS} hostnames`, { count: seen.size + 1 })
			}

			seen.add(host)
		}
	} catch (error) {
		if (isKernelError(error)) {
			throw error
		}

		return fail('music-invalid-allowlist', 'a music allowlist could not be read', { count: -1 })
	}

	if (seen.size === 0) {
		fail('music-invalid-allowlist', `a music allowlist must hold 1..${MAX_MUSIC_ALLOWED_HOSTS} hostnames`, { count: 0 })
	}

	return [...seen]
}

/**
 * Parse a music url first and return the hostname a fetch/render
 * would actually reach. Only https, no embedded credentials: the
 * allowlist decision is made on this parsed hostname, never on the
 * raw string (a string can end in an allowlisted suffix while its
 * parse reaches a different host entirely).
 */
export const parseMusicUrlHost = (rawUrl: unknown): string => {
	// HB-982 addendum 74: the url takes the builder's text cap
	// here too — this public parse (and the allowlist
	// predicate over it) accepted a 100.000-char url the
	// builder path refuses.
	// HB-878 addendum 20: whitespace/control anywhere in
	// the raw url is refused before parsing — the URL
	// parser silently strips tabs/newlines, so a padded
	// url parsed to a host its raw form never named.
	if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > MAX_STICKER_TEXT_LENGTH || CONTROL_OR_SPACE.test(rawUrl)) {
		fail('music-invalid-url', 'a music url must be a non-empty string', {})
	}

	let parsed: URL
	try {
		parsed = new URL(rawUrl as string)
	} catch {
		// HB-982 addendum 180: the rejected url echoes
		// capped, as the allowlist host above.
		return fail('music-invalid-url', 'a music url must be a valid URL', { url: sliceWellFormed(rawUrl as string, 512) })
	}

	if (parsed.protocol !== 'https:') {
		fail('music-invalid-url', 'a music url must use https', { scheme: parsed.protocol })
	}

	if (parsed.username.length > 0 || parsed.password.length > 0) {
		fail('music-invalid-url', 'a music url must not carry credentials', {})
	}

	// HB-878 addendum 7: an explicit non-default port is refused
	// too — the allowlist decision is hostname-only, so an
	// allowlisted host on an arbitrary port passed verbatim, while
	// parseAllowlistHost above already refuses a ported allowlist
	// ENTRY in this same file. (The URL parser normalises the
	// default https port away, so any surviving port is
	// non-default.)
	if (parsed.port.length > 0) {
		fail('music-invalid-url', 'a music url must not carry a non-default port', { port: parsed.port })
	}

	if (parsed.hostname.length === 0) {
		fail('music-invalid-url', 'a music url must carry a hostname', {})
	}

	// HB-878 addendum 20: the trailing-dot spelling of a
	// host is the same host — canonicalise it away so the
	// allowlist comparison sees one spelling.
	const canonicalHost = parsed.hostname.endsWith('.') ? parsed.hostname.slice(0, -1) : parsed.hostname
	if (canonicalHost.length === 0) {
		fail('music-invalid-url', 'a music url must carry a hostname', {})
	}

	return canonicalHost
}

/**
 * The recorded allowlist check. Fail-closed: the default allowlist
 * contents are not recorded, so with no caller-supplied allowlist no
 * host is allowed. A malformed url is simply not allowed (this is a
 * predicate); callers that need the reason use parseMusicUrlHost.
 * Matching is exact hostname or a subdomain of an allowlist entry —
 * 'evil-example.test' does not match the entry 'example.test'.
 */
export const isMusicHostAllowed = (rawUrl: unknown, allowedHosts?: readonly string[]): boolean => {
	// HB-836: a null allowlist reads as "no allowlist" (fail
	// closed, per the contract above) — it used to throw a raw
	// TypeError reading .length.
	// HB-1004 addendum 116: no length pre-read here — the
	// pre-check read `length` and buildMusicAllowlist read it
	// again, so a Proxy whose length changed between the reads
	// was judged by a count nobody validated. The builder pins
	// the count once; an empty list fails there and lands in
	// the same fail-closed verdict.
	if (!allowedHosts) {
		return false
	}

	let allowlist: readonly string[]
	try {
		allowlist = buildMusicAllowlist(allowedHosts)
	} catch {
		return false
	}

	let hostname: string
	try {
		hostname = parseMusicUrlHost(rawUrl)
	} catch {
		return false
	}

	return allowlist.some((entry) => hostname === entry || hostname.endsWith(`.${entry}`))
}

/** Structured variant of the allowlist check for builders: a disallowed host is a rejection, not a silent drop. */
const requireMusicHostAllowed = (rawUrl: unknown, kind: StickerConstructorKind, allowedHosts?: readonly string[]): void => {
	const hostname = parseMusicUrlHost(rawUrl)
	if (allowedHosts !== undefined && !isMusicHostAllowed(rawUrl, allowedHosts)) {
		// HB-982 addendum 180: the refused host echoes
		// capped in the message and the context.
		const echoedHost = sliceWellFormed(hostname, 512)
		fail('music-host-not-allowed', `music host "${echoedHost}" is outside the caller-supplied allowlist`, {
			constructor: kind,
			host: echoedHost
		})
	}
}

// ---- per-constructor descriptive inputs --------------------------------------------
// These shapes describe what a caller would supply; they are this
// layer's own API design for validation purposes and claim nothing
// about any wire layout.

export interface MusicTrackInput {
	title: string
	artist?: string
	url: string
	durationSeconds?: number
}

export interface MusicMessageOptions {
	allowedHosts?: readonly string[]
}

export interface MusicStickerInput {
	stickerRef: string
	music: MusicTrackInput
}

export interface ChannelStickerInput {
	stickerRef: string
	channelId: string
}

export interface LinkStickerInput {
	stickerRef: string
	url: string
}

export interface LocationStickerInput {
	stickerRef: string
	latitude: number
	longitude: number
	name?: string
}

export interface MessageStickerInput {
	stickerRef: string
	messageKey: MessageKeyInput
}

const validateMusicTrack = (value: unknown, kind: StickerConstructorKind, what: string, allowedHosts?: readonly string[]): void => {
	const record = reqRecord(value, kind, what)
	reqText(field(record, 'title', kind, `${what}.title`), kind, `${what}.title`)
	optText(field(record, 'artist', kind, `${what}.artist`), kind, `${what}.artist`)
	// HB-1004 addendum 116: pin the url once — reqText validated
	// one read and the host check re-read the field, so a
	// changing getter was validated as one url and judged as
	// another.
	const url = field(record, 'url', kind, `${what}.url`)
	reqText(url, kind, `${what}.url`)
	requireMusicHostAllowed(url, kind, allowedHosts)
	optNonNegativeInt(field(record, 'durationSeconds', kind, `${what}.durationSeconds`), kind, `${what}.durationSeconds`)
}

// ---- builders: validate, then deferred refusal, per constructor ---------------------

/**
 * HB-729 addendum 40: the music options take a closed
 * key set — a typo (`allowedHost`) used to pass
 * silently, so the host allowlist never applied and
 * the deferred verdict replaced the host refusal.
 */
const rejectUnknownMusicOptionKeys = (options: MusicMessageOptions, kind: StickerConstructorKind): void => {
	let keys: string[]
	try {
		keys = Object.keys(options as Record<string, unknown>)
	} catch {
		return fail('sticker-invalid-input', 'music options could not be read (an accessor threw)', { constructor: kind, what: 'options' })
	}

	for (const key of keys) {
		if (key !== 'allowedHosts') {
			// HB-1018 addendum 118: the capped echo
			// truncates well-formed — a raw slice
			// landing between a surrogate pair's halves
			// manufactured a lone surrogate the error
			// boundary rendered as U+FFFD.
			fail('sticker-invalid-input', `music options received an unrecognised key: ${sliceWellFormed(key, 512)}`, {
				constructor: kind,
				what: 'options'
			})
		}
	}
}

export const buildMusicMessage = (input: MusicTrackInput, options: MusicMessageOptions = {}): never => {
	const kind: StickerConstructorKind = 'music-message'
	// HB-817: the options argument is validated at the boundary —
	// null used to throw a raw TypeError reading .allowedHosts
	// (the default only covers undefined).
	if (options === null || typeof options !== 'object' || isArrayValue(options)) {
		fail('sticker-invalid-input', 'music options must be an object when present', { constructor: kind, what: 'options' })
	}

	rejectUnknownMusicOptionKeys(options, kind)

	validateMusicTrack(input, kind, 'music', field(options as Record<string, unknown>, 'allowedHosts', kind, 'options.allowedHosts') as readonly string[] | undefined)
	return deferred(kind)
}

export const buildMusicSticker = (input: MusicStickerInput, options: MusicMessageOptions = {}): never => {
	const kind: StickerConstructorKind = 'music-sticker'
	// HB-817: same options guard as buildMusicMessage.
	if (options === null || typeof options !== 'object' || isArrayValue(options)) {
		fail('sticker-invalid-input', 'music options must be an object when present', { constructor: kind, what: 'options' })
	}

	rejectUnknownMusicOptionKeys(options, kind)

	const record = reqRecord(input, kind, 'musicSticker')
	reqText(field(record, 'stickerRef', kind, 'musicSticker.stickerRef'), kind, 'musicSticker.stickerRef', true)
	validateMusicTrack(field(record, 'music', kind, 'musicSticker.music'), kind, 'musicSticker.music', field(options as Record<string, unknown>, 'allowedHosts', kind, 'options.allowedHosts') as readonly string[] | undefined)
	return deferred(kind)
}

export const buildChannelSticker = (input: ChannelStickerInput): never => {
	const kind: StickerConstructorKind = 'channel-sticker'
	const record = reqRecord(input, kind, 'channelSticker')
	reqText(field(record, 'stickerRef', kind, 'channelSticker.stickerRef'), kind, 'channelSticker.stickerRef', true)
	const channelId = reqText(field(record, 'channelId', kind, 'channelSticker.channelId'), kind, 'channelSticker.channelId', true)
	// HB-858 addendum 10: a channel target is a newsletter
	// address with a digit user part — a ghost channel id
	// earned the deferred verdict reserved for well-formed
	// targets.
	const parsedChannel = parseJid(channelId)
	if (channelId.length > 256 || parsedChannel === undefined || classifyAddress(channelId) !== 'newsletter' || !/^\d+$/.test(parsedChannel.user)) {
		fail('sticker-invalid-input', 'channelSticker.channelId must name a channel address', { constructor: kind, what: 'channelSticker.channelId' })
	}

	return deferred(kind)
}

export const buildLinkSticker = (input: LinkStickerInput): never => {
	const kind: StickerConstructorKind = 'link-sticker'
	const record = reqRecord(input, kind, 'linkSticker')
	reqText(field(record, 'stickerRef', kind, 'linkSticker.stickerRef'), kind, 'linkSticker.stickerRef', true)
	// HB-1004 addendum 116: same one-read pin as validateMusicTrack.
	const url = field(record, 'url', kind, 'linkSticker.url')
	reqText(url, kind, 'linkSticker.url')
	parseMusicUrlHost(url)
	return deferred(kind)
}

export const buildLocationSticker = (input: LocationStickerInput): never => {
	const kind: StickerConstructorKind = 'location-sticker'
	const record = reqRecord(input, kind, 'locationSticker')
	reqText(field(record, 'stickerRef', kind, 'locationSticker.stickerRef'), kind, 'locationSticker.stickerRef', true)
	reqCoordinate(field(record, 'latitude', kind, 'locationSticker.latitude'), kind, 'locationSticker.latitude', -90, 90)
	reqCoordinate(field(record, 'longitude', kind, 'locationSticker.longitude'), kind, 'locationSticker.longitude', -180, 180)
	optText(field(record, 'name', kind, 'locationSticker.name'), kind, 'locationSticker.name')
	return deferred(kind)
}

export const buildMessageSticker = (input: MessageStickerInput): never => {
	const kind: StickerConstructorKind = 'message-sticker'
	const record = reqRecord(input, kind, 'messageSticker')
	reqText(field(record, 'stickerRef', kind, 'messageSticker.stickerRef'), kind, 'messageSticker.stickerRef', true)
	reqMessageKey(field(record, 'messageKey', kind, 'messageSticker.messageKey'), kind, 'messageSticker.messageKey')
	return deferred(kind)
}
