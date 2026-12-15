// PDO resend-key enumeration (D-1715-B) — LOCAL pure logic.
//
// Recorded facts this module implements (farmed donor diff, ledger
// entry D-1715-B): when a peer-data-operation resend looks a stored
// message up, one key is not enough — the stored record may sit under
// the alternate (LID/PN) form of the chat or of the participant, so
// the candidate keys enumerate the base key plus the alternate-form
// variants. The direction flag is computed from the participant when
// the caller does not know it: a participant matching one of the own
// identities (phone-number form or LID form, device suffix ignored)
// means fromMe. The D-1715-B delta itself: the quoted context's
// participant joins that computation as a fallback identity hint, and
// when the direction is genuinely UNCERTAIN (the caller supplied no
// fromMe at all) the enumeration ALSO carries the opposite-direction
// keys — the base key with the flipped flag, plus the
// alternate-chat variant with the flipped flag — because a resend
// answered under the wrong direction is a resend that never lands.
// The addendum to that delta completes the cross product: the
// alternate-participant variants (with and without the alternate
// chat) also join the opposite-direction set.
//
// Pure and synchronous: alternate forms arrive pre-resolved or via
// the caller's resolver callback (the same seam the recorded code
// used for its own alternate-JID resolution); no port, no I/O, no
// state. Duplicate candidates collapse, order is stable: base,
// alternate-participant, alternate-chat, both-alternates, then the
// opposite-direction pair when the direction is uncertain.

import { classifyAddress } from '../identity/identity.js'
import { parseJid } from '../kernel/codec/jid.js'
import { KernelError } from '../kernel/errors.js'

export interface PdoResendKey {
	remoteJid?: string
	id: string
	fromMe: boolean
	participant?: string
}

export interface PdoResendKeyInput {
	/** Id of the message being resent. */
	targetId: string
	/** Chat the message belongs to, in the caller's form. */
	targetRemoteJid?: string
	/** Alternate form of the chat, when known (else resolved). */
	altRemoteJid?: string
	/** Participant the message is attributed to, when any. */
	targetParticipant?: string
	/** Alternate form of the participant, when known (else resolved). */
	altParticipant?: string
	/** Participant named by the quoted context — the direction fallback (D-1715-B). */
	fallbackParticipant?: string
	/** Direction when the caller knows it; omit when uncertain. */
	targetFromMe?: boolean
	/** The account's own identities (phone-number and LID forms), for the direction computation. */
	ownJids?: readonly (string | undefined)[]
	/** Resolve the alternate form of a JID when the caller did not supply it. */
	resolveAltJid?: (jid: string) => string | undefined
}

/** Own identities accepted per enumeration (HB-982 addendum 13). */
const MAX_OWN_JIDS = 64

// HB-1004 addendum 240: `instanceof` runs getPrototypeOf on
// the caught value, which throws afresh on a revoked proxy
// a host getter threw — inside the catches below that
// exist to produce the structured invalid-input verdict,
// the raw TypeError replaced it. A value that cannot
// answer the prototype question is not structured.
const isKernelErrorValue = (error: unknown): error is KernelError => {
	try {
		return error instanceof KernelError
	} catch {
		return false
	}
}

// HB-1004 addendum 241: Array.isArray throws on a revoked
// proxy too — the ownJids shape probe ran outside any try,
// so a revoked ownJids escaped raw instead of taking the
// structured refusal every other malformed ownJids takes.
const isArrayValue = (value: unknown): value is unknown[] => {
	try {
		return Array.isArray(value)
	} catch {
		return false
	}
}

// HB-953 addendum 2: candidate keys name stored messages —
// a remote chat must be a known digit chat domain and a
// participant (or own identity) a digit user address, the
// same bindings the receive pipeline stores under. Ghost
// domains used to enumerate verbatim, and a ghost
// participant matching a ghost own identity computed a
// fabricated fromMe.
const DIGIT_USER_PART = /^\d+$/
const GROUP_USER_PART = /^\d+(-\d+)?$/
const isDigitChatAddress = (jid: string): boolean => {
	const parsed = parseJid(jid)
	if (parsed === undefined) {
		return false
	}

	switch (classifyAddress(jid)) {
		case 'user-pn':
		case 'user-lid':
		case 'newsletter':
		case 'broadcast':
			return DIGIT_USER_PART.test(parsed.user)
		case 'group':
			return GROUP_USER_PART.test(parsed.user)
		default:
			return false
	}
}
const isDigitUserAddress = (jid: string): boolean => {
	const kind = classifyAddress(jid)
	if (kind !== 'user-pn' && kind !== 'user-lid') {
		return false
	}

	const parsed = parseJid(jid)
	return parsed !== undefined && DIGIT_USER_PART.test(parsed.user)
}

/** Same user = same user part on the same server, device suffix ignored. */
const isSameUser = (a: string, b: string): boolean => {
	const parsedA = parseJid(a)
	const parsedB = parseJid(b)
	if (parsedA === undefined || parsedB === undefined) {
		return a === b
	}

	return parsedA.user === parsedB.user && parsedA.server === parsedB.server
}

const isParticipantMe = (ownJids: readonly (string | undefined)[], candidates: readonly (string | undefined)[]): boolean =>
	candidates.some(
		(candidate) =>
			typeof candidate === 'string' &&
			candidate.length > 0 &&
			ownJids.some((own) => typeof own === 'string' && own.length > 0 && isSameUser(candidate, own))
	)

/**
 * Enumerate the candidate keys for one PDO resend lookup, per the
 * recorded facts in the module header. Throws a structured
 * 'pdo-resend/invalid-input' when the target id is missing — an id is
 * the one field no candidate can be formed without.
 */
export const buildPdoResendKeys = (input: PdoResendKeyInput): PdoResendKey[] => {
	if (!input || typeof input !== 'object') {
		throw new KernelError('pdo-resend/invalid-input', 'a PDO resend key enumeration needs a non-empty targetId', {})
	}

	// Snapshot every caller field once (HB-1004 addendum 40):
	// validating one read and using a later one let a getter-backed
	// input smuggle an empty id, a string ownJids (raw TypeError)
	// or a string fromMe past the checks below.
	// HB-1004 addendum 185: the snapshot reads themselves are
	// guarded — a throwing field getter used to escape raw,
	// with no code, from the very snapshot meant to pin it.
	let targetId: unknown
	let targetRemoteJid: unknown
	let altRemoteJid: unknown
	let targetParticipant: unknown
	let altParticipant: unknown
	let fallbackParticipant: unknown
	let targetFromMe: unknown
	let ownJidsInput: unknown
	let resolveAltJid: unknown
	try {
		targetId = input.targetId
		targetRemoteJid = input.targetRemoteJid
		altRemoteJid = input.altRemoteJid
		targetParticipant = input.targetParticipant
		altParticipant = input.altParticipant
		fallbackParticipant = input.fallbackParticipant
		targetFromMe = input.targetFromMe
		ownJidsInput = input.ownJids
		resolveAltJid = input.resolveAltJid
	} catch (error) {
		if (isKernelErrorValue(error)) {
			throw error
		}

		throw new KernelError('pdo-resend/invalid-input', 'a PDO resend key enumeration input could not be read (an accessor threw)', {})
	}
	// HB-1018 addendum 10: a whitespace-bearing target id is no
	// id — the length-only check enumerated keys under a ghost.
	// HB-1018 addendum 31: C0/DEL control bytes join the refusal
	// at every identifier site in this enumeration.
	if (typeof targetId !== 'string' || targetId.trim().length === 0 || /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(targetId)) {
		throw new KernelError('pdo-resend/invalid-input', 'a PDO resend key enumeration needs a non-empty targetId', {})
	}

	// HB-806 addendum 1: the JID fields join the boundary checks —
	// a number/object remoteJid or participant used to land verbatim
	// in the result keys, which then match no stored record.
	// Null/undefined stay tolerated as "omitted".
	const jidFields: ReadonlyArray<readonly [string, unknown]> = [
		['targetRemoteJid', targetRemoteJid],
		['altRemoteJid', altRemoteJid],
		['targetParticipant', targetParticipant],
		['altParticipant', altParticipant],
		['fallbackParticipant', fallbackParticipant]
	]
	for (const [field, value] of jidFields) {
		// HB-1018 addendum 10: whitespace-bearing JID fields
		// (' ', ' @s.whatsapp.net') passed the length-only check
		// and landed verbatim in the candidate keys.
		if (
			value !== undefined &&
			value !== null &&
			(typeof value !== 'string' || value.trim().length === 0 || /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(value))
		) {
			throw new KernelError('pdo-resend/invalid-input', `${field} must be a non-empty JID string when present`, {})
		}

		// HB-953 addendum 2: the domain binding per role —
		// remote fields name chats, participant fields name
		// users; a ghost-domain value enumerates keys no
		// stored record can sit under.
		if (typeof value === 'string') {
			const isRemote = field === 'targetRemoteJid' || field === 'altRemoteJid'
			if (isRemote ? !isDigitChatAddress(value) : !isDigitUserAddress(value)) {
				throw new KernelError('pdo-resend/invalid-input', `${field} must be a ${isRemote ? 'known chat address' : 'user address'} when present`, {})
			}
		}
	}

	// HB-806: the optional direction inputs are shape-checked at
	// the boundary — a non-array ownJids used to throw a raw
	// TypeError out of isParticipantMe, and a non-boolean
	// targetFromMe leaked verbatim into every result key's fromMe.
	// Null stays tolerated as "omitted", matching the existing
	// ?? / uncertain semantics below.
	if (ownJidsInput !== undefined && ownJidsInput !== null && !isArrayValue(ownJidsInput)) {
		throw new KernelError('pdo-resend/invalid-input', 'ownJids must be an array of JID strings when present', {})
	}

	if (targetFromMe !== undefined && targetFromMe !== null && typeof targetFromMe !== 'boolean') {
		throw new KernelError('pdo-resend/invalid-input', 'targetFromMe must be a boolean when present', {})
	}

	// HB-982 addendum 13: the own-identity list is capped on its
	// pinned length before any element is read — spreading and
	// scanning a caller-sized list whole let one enumeration
	// materialise (and parseJid-scan) without bound. An account
	// carries a handful of own identities (phone-number, LID,
	// hosted forms); 64 is generous headroom.
	// HB-1004 addendum 185: the length pin and the element walk
	// are guarded like the field snapshot — a throwing length
	// or element getter answered raw here too.
	let ownCount = 0
	try {
		ownCount = isArrayValue(ownJidsInput) ? ownJidsInput.length : 0
	} catch (error) {
		if (isKernelErrorValue(error)) {
			throw error
		}

		throw new KernelError('pdo-resend/invalid-input', 'ownJids could not be read (an accessor threw)', {})
	}

	if (ownCount > MAX_OWN_JIDS) {
		throw new KernelError('pdo-resend/invalid-input', `ownJids must hold at most ${MAX_OWN_JIDS} identities`, {})
	}

	const ownJidsSnapshot: (string | undefined)[] = []
	if (isArrayValue(ownJidsInput)) {
		for (let index = 0; index < ownCount; index += 1) {
			// HB-953 addendum 2: an own identity is a digit
			// user address — a ghost-domain entry can never
			// be one of ours, so it takes no part in the
			// direction computation instead of matching a
			// ghost participant into a fabricated fromMe.
			let entry: unknown
			try {
				entry = ownJidsInput[index]
			} catch (error) {
				if (isKernelErrorValue(error)) {
					throw error
				}

				throw new KernelError('pdo-resend/invalid-input', 'ownJids could not be read (an accessor threw)', {})
			}

			ownJidsSnapshot.push(typeof entry === 'string' && isDigitUserAddress(entry) ? entry : undefined)
		}
	}

	const ownJids: readonly (string | undefined)[] = ownJidsSnapshot
	const remoteJid = (targetRemoteJid ?? undefined) as string | undefined
	const participant = (targetParticipant ?? undefined) as string | undefined
	const fallback = (fallbackParticipant ?? undefined) as string | undefined
	const resolveAlt = (jid: string | undefined, supplied: unknown, fits: (value: string) => boolean): string | undefined => {
		// HB-806 addendum 2: an alternate form is the alternate
		// form OF its base — supplied without the base JID it
		// named a participant (or chat) the caller never named,
		// and the enumeration minted keys for that stranger.
		// Without a base the supplied alternate degrades to
		// "no alternate known", exactly like a failing resolver.
		if (jid === undefined || jid.length === 0) {
			return undefined
		}

		// HB-1018 addendum 10: a whitespace-bearing alternate form
		// is no alternate form, supplied or resolved (' @lid' from
		// a resolver used to enter the keys); degrade to "no
		// alternate known", exactly like a failing resolver.
		if (typeof supplied === 'string' && supplied.trim().length > 0 && !/[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(supplied)) {
			return supplied
		}

		if (typeof resolveAltJid !== 'function') {
			return undefined
		}

		try {
			const resolved: unknown = (resolveAltJid as (jid: string) => unknown)(jid)
			// HB-953 addendum 2: a resolved alternate form
			// takes the same domain binding as a supplied
			// one — a ghost-domain answer degrades to "no
			// alternate known", like a failing resolver.
			return typeof resolved === 'string' && resolved.trim().length > 0 && !/[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(resolved) && fits(resolved) ? resolved : undefined
		} catch {
			// A failing resolver degrades to "no alternate form known";
			// the enumeration still carries every other candidate.
			return undefined
		}
	}

	const resolvedAltRemoteJid = resolveAlt(remoteJid, altRemoteJid, isDigitChatAddress)
	const resolvedAltParticipant = resolveAlt(participant, altParticipant, isDigitUserAddress)
	const uncertainFromMe = targetFromMe === undefined || targetFromMe === null
	const computedFromMe =
		(targetFromMe as boolean | undefined) ?? isParticipantMe(ownJids, [participant, resolvedAltParticipant, fallback])

	const keys: PdoResendKey[] = []
	const seen = new Set<string>()
	const push = (key: PdoResendKey): void => {
		// HB-1018 addendum 51: separator-joined signatures
		// collide when a component carries '|' — encode the
		// tuple structurally (absent stays distinct from '').
		const signature = JSON.stringify([key.remoteJid ?? null, key.participant ?? null, key.fromMe ? '1' : '0'])
		if (seen.has(signature)) {
			return
		}

		seen.add(signature)
		keys.push(key)
	}

	const baseKey: PdoResendKey = {
		...(remoteJid !== undefined ? { remoteJid: remoteJid } : {}),
		id: targetId,
		fromMe: computedFromMe,
		...(participant !== undefined ? { participant: participant } : {})
	}
	push(baseKey)
	if (resolvedAltParticipant !== undefined && resolvedAltParticipant !== participant) {
		push({
			...(remoteJid !== undefined ? { remoteJid: remoteJid } : {}),
			id: targetId,
			fromMe: computedFromMe,
			participant: resolvedAltParticipant
		})
	}

	const altRemoteDiffers = resolvedAltRemoteJid !== undefined && resolvedAltRemoteJid !== remoteJid
	if (altRemoteDiffers) {
		push({
			remoteJid: resolvedAltRemoteJid as string,
			id: targetId,
			fromMe: computedFromMe,
			...(participant !== undefined ? { participant: participant } : {})
		})
		if (resolvedAltParticipant !== undefined && resolvedAltParticipant !== participant) {
			push({ remoteJid: resolvedAltRemoteJid as string, id: targetId, fromMe: computedFromMe, participant: resolvedAltParticipant })
		}
	}

	if (uncertainFromMe) {
		// The D-1715-B delta, verbatim in shape: the base key with the
		// opposite direction, then the alternate-chat variant with the
		// opposite direction (carrying the ORIGINAL participant).
		push({ ...baseKey, fromMe: !computedFromMe })
		// D-1715-B addendum: the opposite-direction set also carries
		// the alternate-PARTICIPANT variants — the rationale above
		// ("a resend answered under the wrong direction is a resend
		// that never lands") applies identically when the stored
		// record sits under the participant's alternate form AND the
		// flipped direction; omitting those two combinations left
		// such records unreachable by any enumerated key.
		if (resolvedAltParticipant !== undefined && resolvedAltParticipant !== participant) {
			push({ ...baseKey, participant: resolvedAltParticipant, fromMe: !computedFromMe })
		}

		if (altRemoteDiffers) {
			push({
				remoteJid: resolvedAltRemoteJid as string,
				id: targetId,
				fromMe: !computedFromMe,
				...(participant !== undefined ? { participant: participant } : {})
			})
			if (resolvedAltParticipant !== undefined && resolvedAltParticipant !== participant) {
				push({
					remoteJid: resolvedAltRemoteJid as string,
					id: targetId,
					fromMe: !computedFromMe,
					participant: resolvedAltParticipant
				})
			}
		}
	}

	return keys
}
