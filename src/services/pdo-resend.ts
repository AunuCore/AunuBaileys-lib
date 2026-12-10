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
	if (!input || typeof input !== 'object' || typeof input.targetId !== 'string' || input.targetId.length === 0) {
		throw new KernelError('pdo-resend/invalid-input', 'a PDO resend key enumeration needs a non-empty targetId', {})
	}

	// HB-806: the optional direction inputs are shape-checked at
	// the boundary — a non-array ownJids used to throw a raw
	// TypeError out of isParticipantMe, and a non-boolean
	// targetFromMe leaked verbatim into every result key's fromMe.
	// Null stays tolerated as "omitted", matching the existing
	// ?? / uncertain semantics below.
	if (input.ownJids !== undefined && input.ownJids !== null && !Array.isArray(input.ownJids)) {
		throw new KernelError('pdo-resend/invalid-input', 'ownJids must be an array of JID strings when present', {})
	}

	if (input.targetFromMe !== undefined && input.targetFromMe !== null && typeof input.targetFromMe !== 'boolean') {
		throw new KernelError('pdo-resend/invalid-input', 'targetFromMe must be a boolean when present', {})
	}

	const { targetId, targetRemoteJid, targetParticipant, fallbackParticipant } = input
	const resolveAlt = (jid: string | undefined, supplied: string | undefined): string | undefined => {
		if (supplied !== undefined && supplied.length > 0) {
			return supplied
		}

		if (jid === undefined || jid.length === 0 || typeof input.resolveAltJid !== 'function') {
			return undefined
		}

		try {
			const resolved = input.resolveAltJid(jid)
			return typeof resolved === 'string' && resolved.length > 0 ? resolved : undefined
		} catch {
			// A failing resolver degrades to "no alternate form known";
			// the enumeration still carries every other candidate.
			return undefined
		}
	}

	const resolvedAltRemoteJid = resolveAlt(targetRemoteJid, input.altRemoteJid)
	const resolvedAltParticipant = resolveAlt(targetParticipant, input.altParticipant)
	const uncertainFromMe = input.targetFromMe === undefined || input.targetFromMe === null
	const computedFromMe =
		input.targetFromMe ?? isParticipantMe(input.ownJids ?? [], [targetParticipant, resolvedAltParticipant, fallbackParticipant])

	const keys: PdoResendKey[] = []
	const seen = new Set<string>()
	const push = (key: PdoResendKey): void => {
		const signature = `${key.remoteJid ?? ''}|${key.participant ?? ''}|${key.fromMe ? '1' : '0'}`
		if (seen.has(signature)) {
			return
		}

		seen.add(signature)
		keys.push(key)
	}

	const baseKey: PdoResendKey = {
		...(targetRemoteJid !== undefined ? { remoteJid: targetRemoteJid } : {}),
		id: targetId,
		fromMe: computedFromMe,
		...(targetParticipant !== undefined ? { participant: targetParticipant } : {})
	}
	push(baseKey)
	if (resolvedAltParticipant !== undefined && resolvedAltParticipant !== targetParticipant) {
		push({
			...(targetRemoteJid !== undefined ? { remoteJid: targetRemoteJid } : {}),
			id: targetId,
			fromMe: computedFromMe,
			participant: resolvedAltParticipant
		})
	}

	const altRemoteDiffers = resolvedAltRemoteJid !== undefined && resolvedAltRemoteJid !== targetRemoteJid
	if (altRemoteDiffers) {
		push({
			remoteJid: resolvedAltRemoteJid as string,
			id: targetId,
			fromMe: computedFromMe,
			...(targetParticipant !== undefined ? { participant: targetParticipant } : {})
		})
		if (resolvedAltParticipant !== undefined && resolvedAltParticipant !== targetParticipant) {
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
		if (resolvedAltParticipant !== undefined && resolvedAltParticipant !== targetParticipant) {
			push({ ...baseKey, participant: resolvedAltParticipant, fromMe: !computedFromMe })
		}

		if (altRemoteDiffers) {
			push({
				remoteJid: resolvedAltRemoteJid as string,
				id: targetId,
				fromMe: !computedFromMe,
				...(targetParticipant !== undefined ? { participant: targetParticipant } : {})
			})
			if (resolvedAltParticipant !== undefined && resolvedAltParticipant !== targetParticipant) {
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
