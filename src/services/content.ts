// Shared outbound content building (spec/send-receive-pipeline.md Bagian 8
// and Bagian 9). Generate and relay pass through the ONE builder in this
// file: there is no relay path that copies a protobuf verbatim, so the
// <biz> requirement and the messageSecret stamp can never diverge between
// a freshly built message and a relayed one (the HB-502 class).

import { randomBytes } from 'node:crypto'

import { resolveOutboundAddress, type IdentityMap, type OutboundAddressDecision } from '../identity/identity.js'
import { KernelError } from '../kernel/errors.js'
import {
	buildMessageProto,
	contentKindOf,
	parseMessageProto,
	type ContentInput,
	type ViewOnceVersion
} from './message-proto.js'

/**
 * Content kinds whose stanza must carry a <biz> companion node and whose
 * proto must carry a stamped messageSecret. Mirrors the catalog relay
 * requirements (spec/content-catalog.md entries 4.3 and 31).
 */
export const BIZ_REQUIRED_KINDS: ReadonlySet<string> = new Set(['interactive', 'a2ui', 'buttons', 'list'])

export interface BuildOutgoingOptions {
	/** Fixed 32-byte secret, stamped verbatim. Callers supply it for tests and for poll creation (secret = poll encKey). Generated when a biz-required kind has none. */
	messageSecret?: Uint8Array
	viewOnce?: ViewOnceVersion
	aiLabel?: boolean
	/** Forces the <biz> requirement (and therefore a secret stamp) for any kind. */
	secureMetaServiceLabel?: boolean
}

export interface BuildOutgoingResult {
	protoBytes: Uint8Array
	requiresBiz: boolean
	/** Present exactly when a secret was stamped into the proto. */
	messageSecret?: Uint8Array
}

const validateSecret = (secret: unknown): Uint8Array => {
	if (!(secret instanceof Uint8Array) || secret.length !== 32) {
		throw new KernelError('content/invalid-message-secret', 'a message secret must be a 32-byte Uint8Array', {
			length: secret instanceof Uint8Array ? secret.length : -1
		})
	}

	return secret
}

/**
 * The one shared builder. Biz-required kinds (and any kind under the
 * secure-meta label) always leave with a 32-byte messageSecret stamped;
 * other kinds are stamped only when the caller supplies a secret. The
 * rich tag card (HB-604) is the one exception: its recorded envelope
 * carries no <biz> node, so it is not biz-required, but it must never
 * leave without a stamped secret either — the gap the recorded
 * implementations of this card are known for.
 */
export const buildOutgoing = (content: ContentInput, options: BuildOutgoingOptions = {}): BuildOutgoingResult => {
	const kind = contentKindOf(content)
	const requiresBiz = BIZ_REQUIRED_KINDS.has(kind) || options.secureMetaServiceLabel === true
	let secret = options.messageSecret
	if (secret !== undefined) {
		secret = validateSecret(secret)
	} else if (requiresBiz || kind === 'richTagCard') {
		secret = new Uint8Array(randomBytes(32))
	}

	const protoBytes = buildMessageProto(content, {
		...(secret !== undefined ? { messageSecret: secret } : {}),
		...(options.viewOnce !== undefined ? { viewOnce: options.viewOnce } : {}),
		...(options.aiLabel !== undefined ? { aiLabel: options.aiLabel } : {})
	})
	const result: BuildOutgoingResult = { protoBytes, requiresBiz }
	if (secret !== undefined) {
		result.messageSecret = secret
	}

	return result
}

/**
 * Relay path: an existing proto is parsed and rebuilt through the same
 * builder, so a relayed interactive message gains exactly the <biz>
 * requirement and secret stamp a generated one carries. An existing
 * stamp is preserved unless the caller supplies a replacement.
 */
export const relayOutgoing = (existingProtoBytes: Uint8Array, options: BuildOutgoingOptions = {}): BuildOutgoingResult => {
	const parsed = parseMessageProto(existingProtoBytes)
	const merged: BuildOutgoingOptions = {}
	const secret = options.messageSecret ?? parsed.messageSecret
	if (secret !== undefined) {
		merged.messageSecret = secret
	}

	const viewOnce = options.viewOnce ?? parsed.viewOnce
	if (viewOnce !== undefined) {
		merged.viewOnce = viewOnce
	}

	const aiLabel = options.aiLabel ?? parsed.aiLabel
	if (aiLabel !== undefined) {
		merged.aiLabel = aiLabel
	}

	if (options.secureMetaServiceLabel !== undefined) {
		merged.secureMetaServiceLabel = options.secureMetaServiceLabel
	}

	return buildOutgoing(parsed.content, merged)
}

/** Content kinds that carry a media message (the recorded D-1506-A spoiler scope: image/video/audio/document/sticker, ptv rides the video kind). */
const MEDIA_CONTENT_KINDS: ReadonlySet<string> = new Set(['image', 'video', 'audio', 'document', 'sticker'])

/**
 * Mark a media content value as spoiler (D-1506-A): returns a NEW
 * content object whose media input carries `spoiler: true` — the
 * object-level form of the recorded `contextInfo.isSpoiler` flag.
 * Non-media kinds are refused structurally: the recorded flag lives
 * on media messages only. The flag's byte encoding is PARTIAL (its
 * context field number is recorded nowhere), so a marked value that
 * reaches the byte builder is refused there by name rather than
 * silently unmarked (see spec/content-catalog.md D-1506-A).
 */
export const withMediaSpoiler = (content: ContentInput): ContentInput => {
	const kind = contentKindOf(content)
	if (!MEDIA_CONTENT_KINDS.has(kind)) {
		throw new KernelError('content/not-media', `the spoiler flag applies to media content only, not "${kind}"`, { kind })
	}

	const inner = (content as Record<string, unknown>)[kind] as Record<string, unknown>
	return { [kind]: { ...inner, spoiler: true } } as ContentInput
}

/** True when a media content value carries the spoiler mark (D-1506-A). */
export const mediaSpoilerOf = (content: ContentInput): boolean => {
	const kind = contentKindOf(content)
	if (!MEDIA_CONTENT_KINDS.has(kind)) {
		return false
	}

	const inner = (content as Record<string, unknown>)[kind] as Record<string, unknown>
	return inner['spoiler'] === true
}

export interface AddressAssertOptions {
	/** The peer's alternate address form, when the caller knows it. */
	alternateAddress?: string
	/** Explicit recorded exception to the PN-only rule (pipeline spec Bagian 9). */
	allowLidWhenPnUnknown?: boolean
	/** Identity map used to discover the PN form of a LID address when no alternate was supplied. */
	identity?: IdentityMap
}

/**
 * Addressing gate (pipeline spec Bagian 9): resolves the outbound address
 * for a content kind and throws 'content/address-held' when the decision
 * is held — a PN-only kind whose PN form is unknown must not be sent to
 * the LID form hoping it renders, unless the caller explicitly opted in.
 */
export const assertAddressable = (
	contentKind: string,
	address: string,
	options: AddressAssertOptions = {}
): OutboundAddressDecision => {
	let alternate = options.alternateAddress
	if (alternate === undefined && options.identity !== undefined && typeof address === 'string') {
		alternate = options.identity.pnFor(address)
	}

	const decision = resolveOutboundAddress({
		contentKind,
		address,
		...(alternate !== undefined ? { alternateAddress: alternate } : {}),
		...(options.allowLidWhenPnUnknown !== undefined ? { allowLidWhenPnUnknown: options.allowLidWhenPnUnknown } : {})
	})
	if (decision.held === true) {
		throw new KernelError(
			'content/address-held',
			`content kind "${contentKind}" must be addressed to the phone-number form, which is unknown for ${address}; resolve the peer identity or pass allowLidWhenPnUnknown`,
			{ contentKind, address, rule: decision.rule }
		)
	}

	return decision
}
