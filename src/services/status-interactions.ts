// User status interactions (HB-977) — view and react on a person's
// status post (the broadcast status chat, `status@broadcast`). This
// is the USER status surface; channel status reactions live in
// newsletter-status.ts and follow a different, IQ-based pattern.
//
// Recorded wire facts this module implements (proven live in the
// recording this allocation comes from):
//   - View: ONE receipt stanza
//     { tag: 'receipt', attrs: { id, to: 'status@broadcast',
//       participant: <the author's exact address form>,
//       type: 'read', t: <seconds>, class: 'status' } }
//     with NO `addressing_mode` attribute — adding one makes the
//     server accept the stanza but the view never renders.
//   - React: the audience list (`statusJidList`) is SINGLE-DOMAIN —
//     [author, own] both in the LID domain or both in the
//     phone-number domain; a mixed audience is acknowledged but the
//     author never sees the reaction. The participant is the
//     author's exact form as the status arrived in, and again no
//     `addressing_mode` is stamped. Falling back to the author's
//     other address form is a caller retry decision for when a send
//     throws, not something this module does silently.
//   - One's OWN status is skipped: the server never shows the owner
//     as a viewer or liker of their own post, so both operations
//     refuse it at the boundary instead of sending a dead stanza.
//
// The reaction send itself rides the host's broadcast-capable send
// path (this tree's message service refuses broadcast targets, so
// there is no in-tree stanza send to reuse): this module allocates
// the recorded addressing plan — reaction content plus the
// single-domain audience list — and the view receipt, which is a
// plain stanza and is sent through the session port directly.

import type { SessionPort } from '../client/client.js'
import { classifyAddress } from '../identity/identity.js'
import type { BinaryNode } from '../kernel/codec/index.js'
import { parseJid } from '../kernel/codec/jid.js'
import { KernelError } from '../kernel/errors.js'
import { hasLoneSurrogate } from '../kernel/safe-render.js'
import { adoptThenable } from '../kernel/thenable.js'
import { isDigitUserAddress, type ContentInput } from './message-proto.js'
import { STATUS_BROADCAST_JID } from './status-store.js'

const fail = (code: string, message: string, context?: Record<string, unknown>): never => {
	throw new KernelError(`status-interactions/${code}`, message, context)
}

// HB-1004 addendum 225: Array.isArray itself throws on a revoked
// proxy; the shape probes are guarded so a revoked host value
// takes the site's structured refusal instead of a raw TypeError.
const isArrayValue = (value: unknown): value is unknown[] => {
	try {
		return Array.isArray(value)
	} catch {
		return false
	}
}

const isRecord = (value: unknown): value is Record<string, unknown> => {
	try {
		return typeof value === 'object' && value !== null && !Array.isArray(value)
	} catch {
		return false
	}
}

// fix2490 (HB-676 addendum 275): the definitive failure
// fields — acknowledged false, or a non-empty
// error/errors — beside lawful material mark that
// material's read as failed. A throwing accessor is a
// failure verdict.
const hasDefinitiveFailureFields = (value: unknown): boolean => {
	if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
		return false
	}

	try {
		const record = value as { acknowledged?: unknown; error?: unknown; errors?: unknown }
		if (record.acknowledged === false) {
			return true
		}

		const isRefusal = (field: unknown): boolean =>
			field !== undefined && field !== null && field !== false && field !== 0 && field !== '' && !(Array.isArray(field) && field.length === 0)
		return isRefusal(record.error) || isRefusal(record.errors)
	} catch {
		return true
	}
}

// fix2138 (HB-676 addendum 257): a record ack carrying a
// definitive refusal field — acknowledged:false or a
// present, non-empty error — is the same "not sent" verdict
// false/null already were; only a void ack or a record
// without those fields is lawful. A throwing accessor is
// unreadable, hence refused, never a raw escape.
// fix2490: the ack takes the canonical judgement above,
// so a non-empty errors field refuses too.
const isRefusedAck = (ack: unknown): boolean => {
	if (ack === undefined) {
		return false
	}

	if (!isRecord(ack)) {
		return true
	}

	return hasDefinitiveFailureFields(ack)
}

// HB-1004 addendum 226: instanceof runs getPrototypeOf on the
// caught value, which throws afresh on a revoked proxy inside
// the catch that exists to produce the structured verdict.
const isLiveFunction = (value: unknown): boolean => {
	if (typeof value !== 'function') {
		return false
	}

	try {
		Object.getPrototypeOf(value)
		return true
	} catch {
		return false
	}
}

const isKernelErrorValue = (error: unknown): error is KernelError => {
	try {
		return error instanceof KernelError
	} catch {
		return false
	}
}

// HB-1004 addendum 143: read one host-supplied field, converting a
// throwing getter into the structured invalid-input refusal.
const hostRead = <T>(read: () => T): T => {
	try {
		return read()
	} catch (error) {
		if (isKernelErrorValue(error)) {
			throw error
		}

		return fail('invalid-input', 'status interaction input could not be read (an accessor threw)')
	}
}

const reqRecord = (value: unknown, what: string): Record<string, unknown> => {
	if (!isRecord(value)) {
		fail('invalid-input', `${what} must be an object`, { what })
	}

	return value as Record<string, unknown>
}

/**
 * HB-729 addendum 40: builder inputs take a closed key
 * set — a typo (`ownn`) used to pass silently and skip
 * the own-status guard it named. Unknown keys refuse.
 */
const rejectUnknownStatusKeys = (record: Record<string, unknown>, known: ReadonlySet<string>, what: string): void => {
	let keys: string[]
	try {
		keys = Object.keys(record)
	} catch {
		return fail('invalid-input', `${what} could not be read (an accessor threw)`, { what })
	}

	for (const key of keys) {
		if (!known.has(key)) {
			fail('invalid-input', `${what} received an unrecognised key: ${key.slice(0, 512)}`, { what, key })
		}
	}
}

const STATUS_VIEW_KEYS: ReadonlySet<string> = new Set(['id', 'author', 'timestampSeconds', 'own'])
const STATUS_REACTION_KEYS: ReadonlySet<string> = new Set(['id', 'author', 'own', 'reaction'])

/**
 * HB-977 addendum 1: the own-status check compares user + server,
 * ignoring the device part — the device form (`628222:5@...`, the
 * usual creds.me.id shape) and the bare author form name the same
 * person, and an exact-string comparison let both the view and
 * the react through (the react audience then listed one person
 * twice). Unparseable values fall back to exact equality; the
 * domain check refuses them separately where it applies.
 */
const isSameUser = (a: string, b: string): boolean => {
	if (a === b) {
		return true
	}

	const parsedA = parseJid(a)
	const parsedB = parseJid(b)
	if (parsedA === undefined || parsedB === undefined) {
		return false
	}

	// HB-849 addendum 32: identity compares canonical
	// userpart + address class, not user + server
	// verbatim — the hosted form ('628111@hosted') and a
	// leading-zero spelling name the same person as the
	// plain form, and the exact comparison let one's own
	// status through as a stranger's.
	const kindA = classifyAddress(a)
	const kindB = classifyAddress(b)
	if (kindA !== kindB || (kindA !== 'user-pn' && kindA !== 'user-lid')) {
		return false
	}

	const canonicalUser = (user: string): string => (/^\d+$/.test(user) ? user.replace(/^0+(?=\d)/, '') : user)
	return canonicalUser(parsedA.user) === canonicalUser(parsedB.user)
}

/** HB-982 addendum 47: longest status-interaction identifier/reaction accepted — 100.000-char values rode into the plan whole. */
const MAX_STATUS_INTERACTION_STRING_LENGTH = 1024

const reqString = (value: unknown, what: string): string => {
	// HB-1018 addendum 41: blank or control-bearing ids and
	// reactions name no status interaction.
	if (typeof value !== 'string' || value.length > MAX_STATUS_INTERACTION_STRING_LENGTH || value.trim().length === 0 || /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(value)) {
		fail('invalid-input', `${what} must be a non-empty string within the length cap`, { what })
	}

	return value as string
}

/** The addressing domain of a user address: 'lid' or 'pn'; anything else is not a user address. */
const domainOf = (address: string, what: string): 'lid' | 'pn' => {
	// HB-858 addendum 8: the domain classification alone
	// called 'abc@s.whatsapp.net' a phone-number user, so a
	// ghost author rode into the view receipt's participant
	// and the reaction audience. The digit binding every
	// sibling send surface applies joins the domain check.
	if (!isDigitUserAddress(address)) {
		return fail('invalid-address', `${what} must be a user address (phone-number or LID form) with a digit user part, got "${address}"`, { address })
	}

	const kind = classifyAddress(address)
	if (kind === 'user-lid') {
		return 'lid'
	}

	if (kind === 'user-pn') {
		return 'pn'
	}

	return fail('invalid-address', `${what} must be a user address (phone-number or LID form), got "${address}"`, { address })
}

/** HB-676 addendum 95: render a foreign handoff failure defensively, capped like the sibling surfaces render theirs. */
const safeErrorMessage = (error: unknown): string => {
	try {
		const text = error instanceof Error ? error.message : String(error)
		return typeof text === 'string' ? text.slice(0, 512) : 'unknown error'
	} catch {
		return 'unknown error'
	}
}

export interface StatusViewInput {
	/** Id of the status post being viewed. */
	id: string
	/** The status author's exact address form, as the post arrived in. */
	author: string
	/** Receipt timestamp in seconds; defaults to the current time. */
	timestampSeconds?: number
	/** The caller's own address; when it equals the author the view is refused (own status is skipped). */
	own?: string
}

/**
 * Build the recorded status view receipt: a `read` receipt in the
 * `status` class addressed to the broadcast status chat, carrying
 * the author as participant in their exact form — and deliberately
 * NO `addressing_mode` attribute (see the header).
 */
export const buildStatusViewReceiptNode = (input: StatusViewInput): BinaryNode => {
	const record = reqRecord(input, 'status view input')
	rejectUnknownStatusKeys(record, STATUS_VIEW_KEYS, 'status view input')
	const id = reqString(hostRead(() => record['id']), 'status view id')
	const author = reqString(hostRead(() => record['author']), 'status view author')
	domainOf(author, 'status view author')
	const own = hostRead(() => record['own'])
	if (own !== undefined) {
		reqString(own, 'status view own')
		if (isSameUser(own as string, author)) {
			fail('own-status', 'a status view on one\'s own status is skipped: the owner is never shown as a viewer of their own post')
		}
	}

	let timestampSeconds = Math.floor(Date.now() / 1000)
	const rawTimestamp = hostRead(() => record['timestampSeconds'])
	if (rawTimestamp !== undefined) {
		// HB-974 addendum 43: the wire epoch domain the receive
		// side enforces (2100-01-01) bounds the send side too —
		// an absurd epoch second departed verbatim in `t`.
		if (typeof rawTimestamp !== 'number' || !Number.isSafeInteger(rawTimestamp) || rawTimestamp < 0 || rawTimestamp > 4_102_444_800) {
			fail('invalid-input', 'status view timestampSeconds must be a non-negative integer number of seconds within the wire epoch domain')
		}

		timestampSeconds = rawTimestamp as number
	}

	return {
		tag: 'receipt',
		attrs: {
			id,
			to: STATUS_BROADCAST_JID,
			participant: author,
			type: 'read',
			t: String(timestampSeconds),
			class: 'status'
		}
	}
}

export interface StatusReactionInput {
	/** Id of the status post being reacted to. */
	id: string
	/** The status author's exact address form, as the post arrived in. */
	author: string
	/** The caller's own address, in the SAME domain as the author's form. */
	own: string
	/** Reaction text (emoji); omit or pass an empty string to remove a reaction. */
	reaction?: string
}

export interface StatusReactionPlan {
	/** Reaction content addressed to the broadcast status chat, keyed to the author's exact form. */
	content: ContentInput
	/** The single-domain audience list: [author, own], both in the author's domain. */
	statusJidList: string[]
	/** The participant stamped on the reaction key: the author's exact form. */
	participant: string
}

/**
 * Build the recorded status reaction addressing plan. The audience
 * list is exactly [author, own] and both addresses must sit in ONE
 * domain — a mixed list is refused here rather than acknowledged
 * and silently unseen. Reacting to one's own status is refused
 * (own status is skipped, see the header).
 */
export const buildStatusReactionPlan = (input: StatusReactionInput): StatusReactionPlan => {
	const record = reqRecord(input, 'status reaction input')
	rejectUnknownStatusKeys(record, STATUS_REACTION_KEYS, 'status reaction input')
	const id = reqString(hostRead(() => record['id']), 'status reaction id')
	const author = reqString(hostRead(() => record['author']), 'status reaction author')
	const own = reqString(hostRead(() => record['own']), 'status reaction own')
	if (isSameUser(own, author)) {
		fail('own-status', 'a reaction on one\'s own status is skipped: the owner is never shown as a liker of their own post')
	}

	const authorDomain = domainOf(author, 'status reaction author')
	const ownDomain = domainOf(own, 'status reaction own')
	if (authorDomain !== ownDomain) {
		fail('mixed-domain', 'a status reaction audience must be single-domain: author and own must both be LID form or both be phone-number form', {
			author,
			own
		})
	}

	const reaction = hostRead(() => record['reaction'])
	// HB-1018 addendum 74: a lone surrogate is not a reaction
	// text — it rode into the plan verbatim.
	// HB-982 addendum 47: the reaction text is length-capped
	// like the identifiers above.
	// HB-1018 addendum 109: a whitespace-only or
	// control-bearing reaction passed as reaction text —
	// the newsletter reaction's display alphabet binds
	// here too. The empty string stays the removal form.
	if (
		reaction !== undefined &&
		(typeof reaction !== 'string' ||
			reaction.length > MAX_STATUS_INTERACTION_STRING_LENGTH ||
			hasLoneSurrogate(reaction) ||
			(reaction !== '' && (reaction.trim().length === 0 || /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]/.test(reaction))))
	) {
		fail('invalid-input', 'status reaction reaction must be display text within the length cap when present')
	}

	return {
		content: {
			reaction: {
				key: { chat: STATUS_BROADCAST_JID, id, participant: author },
				text: (reaction as string | undefined) ?? ''
			}
		},
		statusJidList: [author, own],
		participant: author
	}
}

export interface UserStatusInteractor {
	/** Build the recorded view receipt and hand it to the port. Resolves the node once the handoff is known good. */
	viewStatus(input: StatusViewInput): Promise<BinaryNode>
	/** Build the recorded reaction addressing plan for the host's broadcast-capable send path. */
	reactToStatus(input: StatusReactionInput): StatusReactionPlan
}

/**
 * Create the user status interactor bound to one session port. The
 * interactor holds no state beyond the port; create one per
 * session. The view is a plain receipt stanza, sent on sendNode;
 * the reaction is returned as its recorded addressing plan (see the
 * header for why the send is the host's).
 */
export const makeUserStatusInteractor = (port: SessionPort): UserStatusInteractor => {
	// HB-676 addendum 95: sendNode is read exactly once and
	// pinned — the construction check used to validate one
	// read while every view re-read the property, so a
	// flipping getter split the verdict from the handoff.
	let sendNode: SessionPort['sendNode'] | undefined
	try {
		sendNode = port && typeof port === 'object' && !isArrayValue(port) ? port.sendNode : undefined
	} catch {
		sendNode = undefined
	}

	// HB-975 addendum 73: a revoked callable passes
	// typeof yet throws on every call — the construction
	// verdict takes the liveness probe the sibling
	// constructors use.
	// fix2490 (HB-676 addendum 275): a port record or
	// sendNode function carrying definitive failure
	// fields is a port read marked failed — installing
	// the interactor over it takes the same invalid-port
	// verdict an error-only port already earned.
	if (hasDefinitiveFailureFields(port) || hasDefinitiveFailureFields(sendNode) || !isLiveFunction(sendNode)) {
		fail('invalid-port', 'makeUserStatusInteractor requires a session port with sendNode')
	}

	const pinnedSendNode = sendNode as SessionPort['sendNode']
	return {
		async viewStatus(input: StatusViewInput): Promise<BinaryNode> {
			const node = buildStatusViewReceiptNode(input)
			// HB-676 addendum 95: sendNode is typed void, so an
			// async host implementation is type-legal —
			// discarding its result orphaned the rejection
			// while the view reported success, and a
			// synchronous throw escaped raw. The handoff is
			// adopted and awaited, and a non-structured
			// failure takes this surface's send-failed verdict.
			try {
				const ack: unknown = await adoptThenable(pinnedSendNode.call(port, node) as unknown)
				// HB-676 addendum 176 (fix1883): a false/null ack
				// is the port's definitive "not sent" verdict —
				// the view receipt used to resolve as handed off.
				// It takes the throw path below; a void ack stays
				// lawful.
				// HB-676 addendum 221 (fix2016): every other
				// primitive/array ack is the same refusal; a
				// non-array object ack stays lawful.
				// fix2138 (HB-676 addendum 257): a
				// definitive-refusal record
				// (acknowledged:false or a non-empty error)
				// is refused too.
				if (isRefusedAck(ack)) {
					return fail('send-failed', 'the status view handoff to the session port was refused')
				}
			} catch (error) {
				if (isKernelErrorValue(error)) {
					throw error
				}

				return fail('send-failed', 'the status view handoff to the session port failed', {
					reason: safeErrorMessage(error)
				})
			}

			return node
		},
		reactToStatus(input: StatusReactionInput): StatusReactionPlan {
			return buildStatusReactionPlan(input)
		}
	}
}
