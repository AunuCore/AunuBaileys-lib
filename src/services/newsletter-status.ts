// Newsletter status sender (D-1481-C) — LOCAL surface.
//
// Recorded facts this module implements (spec fragment
// spec/catalog-fragments/p2-scheduled.md, written before this code):
// the surface exists as a status node builder, a status reaction node
// builder, a status revoke node builder, an ack parser, and a sender
// factory. ONE stanza shape used here is recorded in this tree: the
// newsletter reaction pattern of NewsletterService.reactToMessage —
// a <message> stanza addressed to the newsletter jid with
// type="reaction" and server_id, carrying a <reaction code="...">
// child, with edit="7" marking a removal. The reaction builder below
// follows that pattern exactly.
//
// NOT recorded, and therefore NOT invented as wire claims: the exact
// server stanza shape for revoking a newsletter status. (The POSTING
// shape was recorded later by D-1704-C addendum 1 — a top-level
// <status> stanza with a <plaintext> child; see
// buildChannelStatusPublishNode below. The older sendStatus node
// stays the LOCAL layout it always was.)
// The status and revoke nodes are this module's own LOCAL node layout
// (a <message> addressed to the newsletter jid whose child carries the
// tree-encoded content bytes / a bare <revoke> child), clearly marked
// as such; their wire conformance stays DEFERRED until the shape is
// recorded. The ack parser is defensive over the tree's general node
// shape (attributes + an <error> child, read through the shared
// stanza-error guard), not a claim about an ack layout.
//
// Every malformed input is rejected at the boundary with a structured
// KernelError whose code starts with 'newsletter-status/'.

import type { TypedBus } from '../bus/bus.js'
import type { SessionPort } from '../client/client.js'
import { classifyAddress } from '../identity/identity.js'
import type { BinaryNode } from '../kernel/codec/index.js'
import { parseJid } from '../kernel/codec/jid.js'
import { KernelError } from '../kernel/errors.js'
import { hasLoneSurrogate } from '../kernel/safe-render.js'
import { adoptThenable, settleThenable } from '../kernel/thenable.js'
import type { ServiceEventMap } from './events-config.js'
import type { DomainService } from './host.js'
import { assertIqOk, attrOf, isCleanIdentifier, stanzaErrorOf } from './iq.js'
import { buildMessageProto, contentKindOf, parseMessageProto, type ContentInput } from './message-proto.js'
import { assertSendableMedia, generateMessageId } from './messages.js'
import type { NewsletterMetadata } from './newsletter.js'

// ---- guards -----------------------------------------------------------------

const fail = (code: string, message: string, context?: Record<string, unknown>): never => {
	throw new KernelError(`newsletter-status/${code}`, message, context)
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

// HB-1004 addendum 226: instanceof runs getPrototypeOf on the
// caught value, which throws afresh on a revoked proxy inside
// the catch that exists to produce the structured verdict.
const isKernelErrorValue = (error: unknown): error is KernelError => {
	try {
		return error instanceof KernelError
	} catch {
		return false
	}
}

// HB-1004 addendum 227: a typeof verdict accepts a revoked
// callable as a live port method; the failure then surfaces
// as a raw TypeError at first use instead of the structured
// invalid-port refusal a non-function earns at construction.
// A function that cannot answer its own prototype is not a
// live callable.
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

/** Read one port method exactly once under guard; an unreadable port answers undefined (HB-1004 addenda 225/227). */
const readPortMethod = (port: unknown, name: string): unknown => {
	try {
		return port !== null && typeof port === 'object' && !isArrayValue(port) ? (port as Record<string, unknown>)[name] : undefined
	} catch {
		return undefined
	}
}

/** Wire epoch bound for stanza timestamps (2100-01-01), the receive pipeline's MAX_WIRE_TIMESTAMP_SECONDS. */
const MAX_STATUS_TIMESTAMP_SECONDS = 4_102_444_800

// HB-676 addendum 93: render a foreign handoff failure
// defensively — a throwing message getter must not replace
// the structured verdict it is being rendered into.
const safeErrorMessage = (error: unknown): string => {
	try {
		const text = error instanceof Error ? error.message : String(error)
		return typeof text === 'string' ? text.slice(0, 512) : 'unknown error'
	} catch {
		return 'unknown error'
	}
}

// HB-1004 addendum 143: read one host/wire-supplied field,
// converting a throwing getter into the structured refusal for
// that boundary.
const hostRead = <T>(read: () => T, code: string): T => {
	try {
		return read()
	} catch (error) {
		if (isKernelErrorValue(error)) {
			throw error
		}

		return fail(code, 'newsletter status input could not be read (an accessor threw)')
	}
}

const reqRecord = (value: unknown, what: string): Record<string, unknown> => {
	if (!isRecord(value)) {
		fail('invalid-input', `${what} must be an object`, { what })
	}

	return value as Record<string, unknown>
}

const reqString = (value: unknown, what: string): string => {
	// HB-1018 addendum 16: every caller here names an identifier
	// or a code (jid, serverId, reaction, id, type), so
	// whitespace anywhere — blank included — names nothing.
	// Addendum 74: a lone surrogate or C0/DEL control names
	// nothing either (a reaction is emoji text, so the
	// zero-width joiner class stays legal).
	if (typeof value !== 'string' || value.length === 0 || /[\s\u0000-\u001f\u007f]/.test(value) || hasLoneSurrogate(value)) {
		fail('invalid-input', `${what} must be a non-empty string`, { what })
	}

	return value as string
}

const reqNewsletterJid = (value: unknown): string => {
	const jid = reqString(value, 'newsletter jid')
	// HB-858 addendum 6: the domain suffix alone is not the
	// binding — 'abc@newsletter' and the ghost spelling
	// '00123@newsletter' classified as newsletter and
	// published statuses to channels that do not exist,
	// resolving as success on a fire-and-forget stanza path
	// with no ack to correct the verdict. The user part
	// takes the canonical digit shape the channel fields
	// elsewhere enforce, within the identifier length cap.
	const user = jid.slice(0, jid.lastIndexOf('@'))
	// HB-849 addendum 14: the canonical shape also caps the
	// userpart at 32 digits, like every other channel binding.
	if (classifyAddress(jid) !== 'newsletter' || jid.length > 256 || !/^(?:0|[1-9][0-9]{0,31})$/.test(user)) {
		fail('invalid-jid', `a newsletter status target must be a newsletter address with a canonical digit user part, got "${jid}"`, { jid })
	}

	return jid
}

/**
 * The canonical channel address a wire sender names, or undefined:
 * a newsletter address whose userpart is canonical decimal (no
 * leading zeros, at most 32 digits), device-stripped — the
 * notification sender binding (HB-849 addendum 14).
 */
const canonicalChannelAddressOf = (value: string): string | undefined => {
	if (classifyAddress(value) !== 'newsletter') {
		return undefined
	}

	const parsed = parseJid(value)
	return parsed !== undefined && /^(?:0|[1-9][0-9]{0,31})$/.test(parsed.user) ? `${parsed.user}@newsletter` : undefined
}

// ---- node builders -------------------------------------------------------------

export interface NewsletterStatusInput {
	jid: string
	/** Status content: any content value the tree message encoder supports (text included). */
	content: ContentInput
}

/**
 * Build the local status node: a <message> addressed to the
 * newsletter jid with one <status> child carrying the tree-encoded
 * content proto bytes. LOCAL layout (see the header): no unrecorded
 * stanza attribute is claimed as a server fact.
 */
export const buildNewsletterStatusNode = (input: NewsletterStatusInput): BinaryNode => {
	const record = reqRecord(input, 'newsletter status input')
	const jid = reqNewsletterJid(hostRead(() => record['jid'], 'invalid-input'))
	// HB-1004 addendum 114: pin content once — the presence check
	// read it and the encoder re-read it, so a changing getter
	// was checked as one value and encoded as another.
	const content = hostRead(() => record['content'], 'invalid-input')
	if (content === undefined) {
		fail('invalid-input', 'a newsletter status needs content')
	}

	const protoBytes = buildMessageProto(content as ContentInput)
	return {
		tag: 'message',
		attrs: { to: jid },
		content: [{ tag: 'status', attrs: {}, content: protoBytes }]
	}
}

export interface NewsletterStatusReactionInput {
	jid: string
	/** Server id of the status being reacted to. */
	serverId: string
	/** Reaction code; omit to remove an existing reaction. */
	reaction?: string
}

/**
 * Build a status reaction node in the exact newsletter reaction
 * pattern this tree records (see the header): type="reaction",
 * server_id, a <reaction code> child — or edit="7" with an empty
 * <reaction> child when the reaction is being removed.
 */
export const buildNewsletterStatusReactionNode = (input: NewsletterStatusReactionInput): BinaryNode => {
	const record = reqRecord(input, 'newsletter status reaction input')
	const jid = reqNewsletterJid(hostRead(() => record['jid'], 'invalid-input'))
	const serverId = reqString(hostRead(() => record['serverId'], 'invalid-input'), 'newsletter status serverId')
	const reactionRaw = hostRead(() => record['reaction'], 'invalid-input')
	const reaction = reactionRaw !== undefined ? reqString(reactionRaw, 'newsletter status reaction') : undefined
	return {
		tag: 'message',
		attrs: {
			to: jid,
			type: 'reaction',
			server_id: serverId,
			...(reaction !== undefined ? {} : { edit: '7' })
		},
		content: [{ tag: 'reaction', attrs: reaction !== undefined ? { code: reaction } : {} }]
	}
}

export interface NewsletterStatusRevokeInput {
	jid: string
	/** Server id of the status being revoked. */
	serverId: string
}

/**
 * Build the local revoke node: a <message> addressed to the
 * newsletter jid with server_id and one bare <revoke> child. LOCAL
 * layout (see the header) — the server revoke stanza shape is not
 * recorded, so this is a validated local surface, not a wire claim.
 */
export const buildNewsletterStatusRevokeNode = (input: NewsletterStatusRevokeInput): BinaryNode => {
	const record = reqRecord(input, 'newsletter status revoke input')
	const jid = reqNewsletterJid(hostRead(() => record['jid'], 'invalid-input'))
	const serverId = reqString(hostRead(() => record['serverId'], 'invalid-input'), 'newsletter status serverId')
	return {
		tag: 'message',
		attrs: { to: jid, server_id: serverId },
		content: [{ tag: 'revoke', attrs: {} }]
	}
}

// ---- channel status publish + receive (D-1704-C addendum 1) -------------------------
//
// The donor commit recorded the wire shape the local layout above
// was waiting for: publishing a channel status sends a TOP-LEVEL
// <status> stanza (not a <message>) addressed to the channel, with
// the message id and a type attribute, carrying ONE <plaintext>
// child with the encoded message proto bytes. Incoming channel
// statuses arrive on the same top-level shape (the CB:status wiring)
// and decode through the same plaintext child.

export interface ChannelStatusPublishInput {
	jid: string
	/** Message id stamped on the stanza (the donor generates it from the own JID). */
	id: string
	/** Status content: any content value the tree message encoder supports. */
	content: ContentInput
	/** Stanza type attribute; the recorded example is 'text'. Defaults to 'text'. */
	type?: string
}

/** Build the recorded channel-status publish stanza (D-1704-C addendum 1). */
export const buildChannelStatusPublishNode = (input: ChannelStatusPublishInput): BinaryNode => {
	const record = reqRecord(input, 'channel status publish input')
	const jid = reqNewsletterJid(hostRead(() => record['jid'], 'invalid-input'))
	const id = reqString(hostRead(() => record['id'], 'invalid-input'), 'channel status id')
	const contentRaw = hostRead(() => record['content'], 'invalid-input')
	if (contentRaw === undefined) {
		fail('invalid-input', 'a channel status needs content')
	}

	const typeRaw = hostRead(() => record['type'], 'invalid-input')
	const type = typeRaw !== undefined ? reqString(typeRaw, 'channel status type') : 'text'
	const protoBytes = buildMessageProto(contentRaw as ContentInput)
	return {
		tag: 'status',
		attrs: { to: jid, id, type },
		content: [{ tag: 'plaintext', attrs: {}, content: protoBytes }]
	}
}

export interface ChannelStatusReceived {
	/** Message id: the stanza id, or its server_id when present. */
	id: string
	/** The channel the status belongs to (the stanza sender). */
	channelJid: string
	/** Stanza type attribute, when present. */
	type?: string
	/** Message timestamp in ms, from the stanza `t` attribute (seconds) when present. */
	messageTimestamp?: number
	/** The decoded message content. */
	content: ContentInput
}

/**
 * Decode an incoming channel-status stanza (D-1704-C addendum 1):
 * a top-level <status> node whose <plaintext> child carries the
 * message proto bytes. Anything else is a structured refusal.
 */
export const parseChannelStatusNode = (node: unknown): ChannelStatusReceived => {
	if (!isRecord(node) || hostRead(() => (node as { tag?: unknown }).tag, 'invalid-status-node') !== 'status') {
		fail('invalid-status-node', 'a channel status must arrive as a top-level <status> stanza')
	}

	const statusNode = node as unknown as BinaryNode
	const attrsRaw = hostRead(() => statusNode.attrs, 'invalid-status-node')
	const attrs = isRecord(attrsRaw) ? attrsRaw : {}
	const fromRaw = hostRead(() => attrs['from'], 'invalid-status-node')
	// HB-849 addendum 14: the sender binds to its canonical
	// channel address, like the notification side — a ghost
	// spelling ('abc@newsletter', a leading-zero id) decoded
	// as a status from a channel that does not exist. A
	// device suffix drops into the canonical form.
	const channelJid = typeof fromRaw === 'string' ? canonicalChannelAddressOf(fromRaw) : undefined
	if (channelJid === undefined) {
		return fail('invalid-status-node', 'a channel status stanza must be addressed from a newsletter channel', {})
	}

	// HB-1018 addendum 16: a whitespace-bearing id/server_id is
	// absent, the ack-parser rule — a blank server_id must not
	// shadow a valid id, and blank alone is still refused.
	// HB-1051 addendum 1: parser and ack builder now share
	// one id contract — the clean-identifier binding (the
	// 256-char cap included). The parser used to accept an
	// id the ack builder could never name, so the status
	// parsed, emitted, and redelivered forever unacked.
	const nonBlankId = (value: unknown): string | undefined =>
		typeof value === 'string' && value.length > 0 && !/[\s\u0000-\u001f\u007f]/.test(value) && !hasLoneSurrogate(value) ? value : undefined
	const cleanId = (value: unknown): string | undefined => (isCleanIdentifier(value) ? value : undefined)
	const id = cleanId(hostRead(() => attrs['server_id'], 'invalid-status-node')) ?? cleanId(hostRead(() => attrs['id'], 'invalid-status-node'))
	if (id === undefined) {
		return fail('invalid-status-node', 'a channel status stanza carries neither an id nor a server_id')
	}

	const contentRaw = hostRead(() => statusNode.content, 'invalid-status-node')
	const children = isArrayValue(contentRaw) ? contentRaw : []
	const plain = hostRead(
		() =>
			children.find(
				(child) => child !== null && typeof child === 'object' && (child as BinaryNode).tag === 'plaintext' && (child as BinaryNode).content instanceof Uint8Array
			) as BinaryNode | undefined,
		'invalid-status-node'
	)
	if (plain === undefined) {
		return fail('invalid-status-node', 'a channel status stanza carries no <plaintext> message payload')
	}

	const parsed = parseMessageProto(hostRead(() => plain.content, 'invalid-status-node') as Uint8Array).content
	// HB-1019 addendum 2: the stanza `t` is decimal epoch
	// seconds or it is nothing — Number() accepted hex,
	// exponent and fractional spellings and huge digit runs
	// (1e23, Infinity), fabricating timestamps that render
	// as Invalid Date downstream. Strict decimal digits,
	// a safe integer, and the tree's wire epoch bound
	// (2100-01-01); anything else omits the timestamp.
	const tRaw = hostRead(() => attrs['t'], 'invalid-status-node')
	const tSeconds = typeof tRaw === 'string' && /^[0-9]+$/.test(tRaw) ? Number(tRaw) : Number.NaN
	const typeRaw = nonBlankId(hostRead(() => attrs['type'], 'invalid-status-node'))
	return {
		id,
		channelJid,
		...(typeRaw !== undefined ? { type: typeRaw as string } : {}),
		...(Number.isSafeInteger(tSeconds) && tSeconds > 0 && tSeconds <= MAX_STATUS_TIMESTAMP_SECONDS ? { messageTimestamp: tSeconds * 1000 } : {}),
		content: parsed
	}
}

// ---- channel status receive wiring (D-1704-C, receive side) -------------------------
//
// The parser above has existed since the publish shape was recorded;
// what was missing is the wiring that feeds it. The recorded receive
// behaviour: a top-level <status> stanza whose sender is a channel
// and whose <plaintext> child decodes is surfaced as an event; a
// <status> stanza that is NOT a channel status is answered with a
// stanza ack (the tree's recorded ack shape, with the stanza's own
// class) so it is neither swallowed nor redelivered forever.
// HB-1051: a decoded channel status is acked too, after its emit —
// an unacked status is redelivered by the server, and a bounded
// dedupe on (channelJid, id) keeps each redelivery to one event.

/** Events of the channel-status receiver, declared on its own bus map. */
export type ChannelStatusEventMap = {
	'newsletter.channel-status': { status: ChannelStatusReceived }
}

/**
 * Build the ACK answering one <status> stanza that is not a channel
 * status, following the tree's recorded ack shape (the notification
 * ack pattern with the stanza's own class): <ack class="status" id
 * to>, echoing the stanza's type/participant/recipient when present.
 * A stanza without a sender or an id cannot be acked and yields
 * undefined.
 */
export const buildChannelStatusAckNode = (node: unknown): BinaryNode | undefined => {
	let tag: unknown
	try {
		tag = node && typeof node === 'object' ? (node as BinaryNode).tag : undefined
	} catch {
		return undefined
	}

	if (!node || typeof node !== 'object' || tag !== 'status') {
		return undefined
	}

	const stanza = node as BinaryNode
	const from = attrOf(stanza, 'from')
	// HB-1051 addendum 1: a stanza naming itself only by
	// server_id is acked by that id — the parser accepts
	// server_id as the status identity, so the ack builder
	// must be able to name it too. The id attribute wins
	// when both are stated (it names the stanza).
	const idAttr = attrOf(stanza, 'id')
	const serverIdAttr = attrOf(stanza, 'server_id')
	const id = isCleanIdentifier(idAttr) ? idAttr : isCleanIdentifier(serverIdAttr) ? serverIdAttr : undefined
	// HB-1018 addendum 30: same clean-identifier binding as the
	// call ack — whitespace/C0/DEL identifiers are not acked or
	// echoed.
	if (!isCleanIdentifier(from) || id === undefined) {
		return undefined
	}

	const attrs: Record<string, string> = { class: 'status', id, to: from }
	const type = attrOf(stanza, 'type')
	if (isCleanIdentifier(type)) {
		attrs['type'] = type
	}

	const participant = attrOf(stanza, 'participant')
	if (isCleanIdentifier(participant)) {
		attrs['participant'] = participant
	}

	const recipient = attrOf(stanza, 'recipient')
	if (isCleanIdentifier(recipient)) {
		attrs['recipient'] = recipient
	}

	return { tag: 'ack', attrs }
}

/** HB-1051: channel statuses remembered for redelivery dedupe (invariant A: every collection is bounded). */
const MAX_CHANNEL_STATUS_DEDUPE = 1024

/**
 * Receive-side wiring for channel statuses (D-1704-C): subscribes to
 * top-level <status> stanzas on the session port, decodes channel
 * statuses through parseChannelStatusNode and emits them as
 * 'newsletter.channel-status', and acks every <status> stanza — a
 * decoded channel status after its emit, anything else on the ack
 * path (HB-1051). A bounded dedupe on (channelJid, id) keeps a
 * redelivered status to one event; the redelivery is still acked.
 * Owns exactly one port subscription; dispose() releases it and
 * clears the dedupe window. Peer data never breaks the receive
 * loop: a malformed stanza degrades to the ack path, and a failed
 * ack send is a missed redelivery guard, never a crash.
 */
export class ChannelStatusReceiver implements DomainService {
	readonly name = 'newsletter-status'
	private unsubscribe: (() => void) | undefined
	private readonly seenStatuses = new Map<string, true>()
	// HB-899 addendum 7: registration is its own flag — the
	// port's return value used to double as the idempotence
	// guard, so a port answering undefined (or a truthy
	// non-function) re-registered on every start() and
	// dispose() could not release what it held.
	private subscribed = false
	/**
	 * HB-899 addendum 13: the subscription generation. A
	 * handler whose release failed (dead handle, async
	 * adoption still pending) stays registered at the port;
	 * the generation moves on dispose/restart so the
	 * orphaned handler stays inert instead of acking a
	 * second time beside its replacement.
	 */
	private subscriptionGeneration = 0
	/**
	 * HB-1004 addendum 258 + HB-975 addendum 66: the port and
	 * bus slots, snapshotted and bound at construction.
	 * start() read `this.port.onNode` live, so a slot revoked
	 * after construction threw raw at subscribe time; bus.emit
	 * and port.sendNode were never judged at all, so a dead
	 * emit/ack path silently lost valid statuses.
	 */
	private readonly portOnNode: SessionPort['onNode']
	private readonly portSendNode: SessionPort['sendNode']
	private readonly busEmit: TypedBus<ChannelStatusEventMap>['emit'] | undefined

	constructor(
		private readonly port: SessionPort,
		private readonly bus?: TypedBus<ChannelStatusEventMap>
	) {
		// HB-821: refuse a missing port at construction with a
		// structured error instead of letting start() throw a raw
		// TypeError (mirrors the guarded makeNewsletterStatusSender
		// in this same module).
		const onNodeSlot = readPortMethod(port, 'onNode')
		if (!isLiveFunction(onNodeSlot)) {
			fail('invalid-port', 'ChannelStatusReceiver requires a session port with onNode')
		}

		const sendNodeSlot = readPortMethod(port, 'sendNode')
		if (!isLiveFunction(sendNodeSlot)) {
			fail('invalid-port', 'ChannelStatusReceiver requires a session port with sendNode')
		}

		const bindSlot = <T extends (...args: never[]) => unknown>(slot: unknown): T => {
			try {
				return (slot as T).bind(port) as T
			} catch {
				return fail('invalid-port', 'ChannelStatusReceiver port slots could not be bound')
			}
		}
		this.portOnNode = bindSlot<SessionPort['onNode']>(onNodeSlot)
		this.portSendNode = bindSlot<SessionPort['sendNode']>(sendNodeSlot)

		if (bus !== undefined) {
			const emitSlot = readPortMethod(bus, 'emit')
			if (!isLiveFunction(emitSlot)) {
				fail('invalid-port', 'ChannelStatusReceiver bus must be an event bus with an emit() method')
			}

			try {
				this.busEmit = (emitSlot as TypedBus<ChannelStatusEventMap>['emit']).bind(bus)
			} catch {
				fail('invalid-port', 'ChannelStatusReceiver bus.emit could not be bound')
			}
		}
	}

	start(): void {
		if (this.subscribed) {
			return
		}

		const generation = this.subscriptionGeneration + 1
		this.subscriptionGeneration = generation
		let unsubscribe: unknown
		try {
			unsubscribe = this.portOnNode('status', (node) => {
				if (!this.subscribed || generation !== this.subscriptionGeneration) {
					return
				}

				try {
					this.handleStatusNode(node)
				} catch {
					// Peer data must never break the receive loop.
				}
			})
		} catch (error) {
			this.subscriptionGeneration += 1
			if (isKernelErrorValue(error)) {
				throw error
			}

			fail('invalid-port', 'the channel status subscription could not be started')
		}

		// HB-899 addendum 13: a revoked callable handle takes
		// the refusal a non-function handle takes at sibling
		// services — the registration it stranded stays inert
		// under the moved generation. A thenable handle is
		// adopted: the subscription is live under the flag
		// while adoption runs, and a handle resolving after
		// dispose is released on arrival instead of leaking.
		if (typeof unsubscribe === 'function') {
			if (!isLiveFunction(unsubscribe)) {
				this.subscriptionGeneration += 1
				fail('invalid-port', 'the channel status subscription returned a dead unsubscribe handle')
			}

			this.subscribed = true
			this.unsubscribe = unsubscribe as () => void
			return
		}

		let thenable = false
		try {
			thenable =
				unsubscribe !== null &&
				(typeof unsubscribe === 'object' || typeof unsubscribe === 'function') &&
				typeof (unsubscribe as { then?: unknown }).then === 'function'
		} catch {
			thenable = false
		}

		this.subscribed = true
		if (thenable) {
			void adoptThenable(unsubscribe as PromiseLike<unknown>).then(
				(resolved) => {
					if (typeof resolved === 'function' && isLiveFunction(resolved)) {
						if (this.subscribed && generation === this.subscriptionGeneration) {
							this.unsubscribe = resolved as () => void
						} else {
							try {
								settleThenable((resolved as () => unknown)())
							} catch {
								// The generation guard already silences it.
							}
						}
					}
				},
				() => {
					// A failed adoption leaves the flag-held
					// subscription; dispose still silences it.
				}
			)
		}
		// HB-899 addendum 7: anything else leaves the
		// subscription held by the flag alone (the handler
		// above checks it, so dispose still silences a
		// subscription the port gave no handle for).
	}

	dispose(): void {
		// HB-899 addendum 7: release the registration
		// BEFORE calling the handle — a throwing
		// unsubscribe used to leave the handle in place,
		// so every retry threw again and start() never
		// re-registered. The throw itself is structured,
		// never the port's raw error.
		// HB-899 addendum 13: the generation moves first, so
		// a handler whose release fails stays inert across
		// the restart instead of acking twice.
		this.subscriptionGeneration += 1
		const unsubscribe = this.unsubscribe
		this.unsubscribe = undefined
		this.subscribed = false
		this.seenStatuses.clear()
		if (unsubscribe !== undefined) {
			try {
				// HB-676 addendum 110: the unsubscribe result
				// was discarded — an async release rejecting
				// escaped dispose() as an unhandled rejection.
				// Settle it like the sibling services do.
				settleThenable(unsubscribe())
			} catch {
				fail('unsubscribe-failed', 'the channel status subscription could not be released')
			}
		}
	}

	private handleStatusNode(node: BinaryNode): void {
		let received: ChannelStatusReceived | undefined
		try {
			received = parseChannelStatusNode(node)
		} catch {
			received = undefined
		}

		let dedupeKey: string | undefined
		if (received !== undefined) {
			// HB-1051: a decoded status used to emit and
			// return unacked, so the server redelivered it
			// and every redelivery emitted again. The status
			// is acked after its emit; a redelivery of an
			// already-emitted (channelJid, id) is acked
			// without a second emit. The dedupe mark lands
			// only after the emit succeeds — an emit that
			// throws leaves the stanza unacked and unmarked,
			// so its redelivery retries the emit instead of
			// being swallowed.
			dedupeKey = JSON.stringify([received.channelJid, received.id])
			if (!this.seenStatuses.has(dedupeKey)) {
				const emitResult: unknown = this.busEmit?.('newsletter.channel-status', { status: received })
				this.seenStatuses.set(dedupeKey, true)
				while (this.seenStatuses.size > MAX_CHANNEL_STATUS_DEDUPE) {
					const oldest = this.seenStatuses.keys().next().value as string
					this.seenStatuses.delete(oldest)
				}

				// HB-676 addendum 118: an async emit result was
				// discarded — its rejection orphaned after the
				// dedupe mark landed. Settle it; a rejected
				// emit releases the mark so the redelivery
				// retries the emit.
				const markKey = dedupeKey
				void adoptThenable(emitResult as PromiseLike<unknown>).then(undefined, () => {
					this.seenStatuses.delete(markKey)
				})
			}
		}

		const ack = buildChannelStatusAckNode(node)
		if (ack !== undefined) {
			// HB-676 addendum 118: the ack send's async result
			// was discarded the same way — a rejected ack
			// orphaned and the dedupe mark kept the status
			// from ever re-acking. Settle it; an ack failure
			// (sync or async) releases the mark so the
			// redelivery emits and acks again.
			try {
				const ackResult: unknown = this.portSendNode(ack)
				const markKey = dedupeKey
				void adoptThenable(ackResult as PromiseLike<unknown>).then(undefined, () => {
					if (markKey !== undefined) {
						this.seenStatuses.delete(markKey)
					}
				})
			} catch {
				if (dedupeKey !== undefined) {
					this.seenStatuses.delete(dedupeKey)
				}
				// A failed ack is a missed redelivery guard, never a crash.
			}
		}
	}
}

// ---- channel status service (SW CH) ---------------------------------------------------
//
// First-class channel-status posting: the raw publishChannelStatus
// sender above leaves the stanza id, the admin gate and the type
// attribute to the host. This service owns all three — it resolves
// the caller's role on the channel through the injected metadata
// fetch (the metadata query already asks for viewer_metadata, whose
// role the tree now surfaces as NewsletterMetadata.viewerRole),
// refuses anyone who is not the channel OWNER or an ADMIN (fail
// closed: a missing role is a refusal, never a pass), stamps a fresh
// message id, and only then builds and sends the recorded publish
// stanza. The type attribute is derived ONLY for text content (the
// one recorded mapping, 'text'); any other content kind must carry
// an explicit type from the caller — no per-kind mapping is invented.

export interface ChannelStatusPostInput {
	jid: string
	/** Status content: any content value the tree message encoder supports. */
	content: ContentInput
	/** Stanza type attribute. Required for non-text content; text content defaults to 'text'. */
	type?: string
}

export interface ChannelStatusPostResult {
	id: string
	jid: string
	type: string
}

export class ChannelStatusService implements DomainService {
	readonly name = 'channel-status'

	constructor(
		private readonly port: SessionPort,
		private readonly fetchMetadata: (jid: string) => Promise<NewsletterMetadata>,
		private readonly bus?: TypedBus<ServiceEventMap>
	) {
		// HB-821 pattern (mirrors ChannelStatusReceiver in this same
		// module): refuse an unusable port or metadata fetch at
		// construction with a structured error instead of failing
		// later with a raw TypeError on first use.
		if (!isLiveFunction(readPortMethod(port, 'sendNode'))) {
			fail('invalid-port', 'ChannelStatusService requires a session port with sendNode')
		}

		if (!isLiveFunction(fetchMetadata)) {
			fail('invalid-input', 'ChannelStatusService requires a fetchMetadata function')
		}
	}

	// Send-only surface: no port subscription is owned, so there is
	// nothing to release — start/dispose are no-ops, mirroring the
	// tree's other send-only services (ChatsService).
	start(): void {}

	dispose(): void {}

	/** Post one status to a channel the caller owns or administers. */
	async postStatus(input: ChannelStatusPostInput): Promise<ChannelStatusPostResult> {
		const record = reqRecord(input, 'channel status post input')
		const jid = reqNewsletterJid(hostRead(() => record['jid'], 'invalid-input'))
		// HB-1004 addendum 114: pin content and type once — each
		// was presence-checked and then re-read, so a changing
		// getter shipped a type/content pair that was never the
		// one validated.
		const contentRaw = hostRead(() => record['content'], 'invalid-input')
		if (contentRaw === undefined) {
			fail('invalid-input', 'a channel status needs content')
		}

		const content = contentRaw as ContentInput
		const kind = contentKindOf(content)
		let type: string
		const typeRaw = hostRead(() => record['type'], 'invalid-input')
		if (typeRaw !== undefined) {
			type = reqString(typeRaw, 'channel status type')
		} else if (kind === 'text') {
			type = 'text'
		} else {
			return fail('type-required', `channel status content of kind "${kind}" needs an explicit type`, { kind })
		}

		// HB-973 addendum 3: channel status posting encodes
		// content without passing through send(), so the keyless
		// non-plaintext media gate must run here too — otherwise
		// undecryptable media posts as a false success.
		assertSendableMedia(content)

		// HB-1004 addendum 227: the metadata handoff sits
		// outside the sendNode wrap below — a fetch that
		// throws (or answers through a revoked callable)
		// takes this surface's structured verdict instead of
		// escaping raw.
		let metadata: NewsletterMetadata
		try {
			metadata = await adoptThenable(this.fetchMetadata(jid))
		} catch (error) {
			if (isKernelErrorValue(error)) {
				throw error
			}

			return fail('metadata-failed', 'the channel metadata fetch failed', {
				jid,
				reason: safeErrorMessage(error)
			})
		}
		// HB-1007 addendum 7: the role below authorises posting
		// to THIS channel, so the metadata must be this
		// channel's — another channel's OWNER metadata (or a
		// ghost id) walked through the fail-closed gate and
		// posted to a channel the caller may not administer.
		// The id is read exactly once, like the role.
		const metadataId = hostRead(() => (metadata && typeof metadata === 'object' ? metadata.id : undefined), 'metadata-mismatch')
		if (metadataId !== jid) {
			fail('metadata-mismatch', 'channel metadata does not belong to the target channel', {
				jid,
				metadataId: typeof metadataId === 'string' ? metadataId : null
			})
		}

		// HB-1004 add. 25: read viewerRole exactly once — the typeof
		// check and the assignment used to read it separately, so a
		// getter returning 'GUEST' at the check and 'OWNER' at the
		// assignment walked straight through the fail-closed admin
		// gate below.
		const viewerRole = hostRead(() => (metadata && typeof metadata === 'object' ? metadata.viewerRole : undefined), 'not-admin')
		const role = typeof viewerRole === 'string' ? viewerRole : undefined
		if (role !== 'OWNER' && role !== 'ADMIN') {
			fail('not-admin', 'only the channel owner or an admin may post a channel status', { role: role ?? null })
		}

		const id = generateMessageId()
		const node = buildChannelStatusPublishNode({ jid, id, content, type })
		// HB-676 addendum 93: sendNode is typed void, so an
		// async host implementation is type-legal — discarding
		// its result orphaned the rejection and resolved the
		// post as sent while the handoff had failed. The
		// handoff is adopted and awaited like the factory
		// sends (addendum 83), and a non-structured failure
		// takes this surface's own send-failed verdict.
		try {
			await adoptThenable(this.port.sendNode(node) as unknown)
		} catch (error) {
			if (isKernelErrorValue(error)) {
				throw error
			}

			return fail('send-failed', `the channel status handoff to the session port failed: ${safeErrorMessage(error)}`, {
				jid,
				reason: safeErrorMessage(error)
			})
		}

		return { id, jid, type }
	}

	/** Post a plain-text status to a channel the caller owns or administers. */
	async postTextStatus(jid: string, text: string): Promise<ChannelStatusPostResult> {
		// HB-1018 addendum 16: whitespace-only text posted as a
		// false success; it is empty, like '' already was.
		if (typeof text !== 'string' || text.trim().length === 0 || hasLoneSurrogate(text)) {
			fail('invalid-input', 'a text channel status needs a non-empty text', { what: 'text' })
		}

		return this.postStatus({ jid, content: { text } })
	}
}

// ---- ack parsing ------------------------------------------------------------------

export interface NewsletterStatusAck {
	id?: string
	serverId?: string
}

/**
 * Parse a status ack node: the id / server_id attributes are read
 * back, and an error carried by the node (an <error> child or an
 * error type, per the shared stanza-error guard) becomes a structured
 * 'newsletter-status/ack-error' carrying the stanza's own code and
 * text. A node with neither identity nor error is not an ack.
 */
export const parseNewsletterStatusAck = (node: unknown): NewsletterStatusAck => {
	if (!isRecord(node) || typeof hostRead(() => (node as { tag?: unknown }).tag, 'invalid-ack') !== 'string') {
		fail('invalid-ack', 'a newsletter status ack must be a stanza node')
	}

	const ackNode = node as unknown as BinaryNode
	const info = stanzaErrorOf(ackNode)
	if (info !== undefined) {
		fail('ack-error', `the newsletter status was rejected${info.text ? `: ${info.text}` : ''}`, {
			...(info.code !== undefined ? { stanzaCode: info.code } : {}),
			...(info.text !== undefined ? { stanzaText: info.text } : {})
		})
	}

	const attrsRaw = hostRead(() => ackNode.attrs, 'invalid-ack')
	const attrs = isRecord(attrsRaw) ? attrsRaw : {}
	// HB-1018 addendum 9: a whitespace-bearing ack id/server_id
	// names no message — the length-only read surfaced ' ' as the
	// ack identity. It counts as absent, like the empty string,
	// so an ack carrying nothing else is still refused below.
	const nonBlankAttr = (value: unknown): string | undefined =>
		typeof value === 'string' && value.length > 0 && !/[\s\u0000-\u001f\u007f]/.test(value) && !hasLoneSurrogate(value) ? value : undefined
	const id = nonBlankAttr(hostRead(() => attrs['id'], 'invalid-ack'))
	const serverId = nonBlankAttr(hostRead(() => attrs['server_id'], 'invalid-ack'))
	if (id === undefined && serverId === undefined) {
		fail('invalid-ack', 'a newsletter status ack carries neither an id nor a server_id')
	}

	return {
		...(id !== undefined ? { id } : {}),
		...(serverId !== undefined ? { serverId } : {})
	}
}

// ---- sender factory ----------------------------------------------------------------------

export interface NewsletterStatusSender {
	/** Build the local status node and hand it to the port. Resolves the node once the handoff is known good. */
	sendStatus(input: NewsletterStatusInput): Promise<BinaryNode>
	/** Build a status reaction node, send it through the port query path (the recorded reaction pattern), validate the reply and parse its ack. */
	reactToStatus(input: NewsletterStatusReactionInput): Promise<NewsletterStatusAck>
	/** Build the local revoke node and hand it to the port. Resolves the node once the handoff is known good. */
	revokeStatus(input: NewsletterStatusRevokeInput): Promise<BinaryNode>
	/** Build the recorded channel-status publish stanza (D-1704-C addendum 1) and hand it to the port. Resolves the node once the handoff is known good. */
	publishChannelStatus(input: ChannelStatusPublishInput): Promise<BinaryNode>
}

/**
 * Create a newsletter status sender bound to one session port. The
 * sender holds no state of its own beyond the port; create one per
 * session. Status and revoke sends hand their node to sendNode and
 * await the handoff (their wire ack shape is unrecorded, so no
 * reply is parsed); the reaction send follows the recorded pattern
 * end to end — port.query, the shared reply validation, then the
 * ack parser.
 */
/**
 * HB-973 addendum 3: the factory sends below encode content
 * without passing through send(), so they run the same keyless
 * non-plaintext media gate before building or sending anything.
 * A missing content value stays the builder's own verdict.
 */
const assertStatusContentSendable = (input: unknown): void => {
	const content = isRecord(input) ? hostRead(() => input['content'], 'invalid-input') : undefined
	if (content !== undefined) {
		assertSendableMedia(content as ContentInput)
	}
}

export const makeNewsletterStatusSender = (port: SessionPort): NewsletterStatusSender => {
	if (!isLiveFunction(readPortMethod(port, 'sendNode')) || !isLiveFunction(readPortMethod(port, 'query'))) {
		fail('invalid-port', 'makeNewsletterStatusSender requires a session port with sendNode and query')
	}

	// HB-676 addendum 104: every factory handoff takes the
	// postStatus wrap — a port failure keeps its structured
	// code when it has one and otherwise becomes this
	// surface's send-failed verdict, never the port's raw
	// throw. The KernelError check is guarded (HB-1004
	// addendum 226) so a revoked thrown value cannot explode
	// inside the catch.
	const handoff = async <T>(run: () => PromiseLike<T> | T): Promise<T> => {
		try {
			return await adoptThenable(run())
		} catch (error) {
			if (isKernelErrorValue(error)) {
				throw error
			}

			return fail('send-failed', `the newsletter status handoff to the session port failed: ${safeErrorMessage(error)}`, {
				reason: safeErrorMessage(error)
			})
		}
	}

	// HB-676 addendum 83: sendNode is typed void, so an async host
	// implementation is type-legal — discarding its result orphaned
	// the rejection and returned the node as if sent. Every handoff
	// is adopted and awaited, exactly as reactToStatus already
	// adopts its query: the node resolves only once the port is
	// known to have taken it, and a failed handoff reaches the
	// caller instead of the unhandled-rejection void.
	return {
		async sendStatus(input: NewsletterStatusInput): Promise<BinaryNode> {
			assertStatusContentSendable(input)
			const node = buildNewsletterStatusNode(input)
			await handoff(() => port.sendNode(node) as unknown)
			return node
		},
		async reactToStatus(input: NewsletterStatusReactionInput): Promise<NewsletterStatusAck> {
			const node = buildNewsletterStatusReactionNode(input)
			const result = await handoff(() => port.query(node))
			assertIqOk(result, 'newsletter-status:reaction')
			return parseNewsletterStatusAck(result)
		},
		async revokeStatus(input: NewsletterStatusRevokeInput): Promise<BinaryNode> {
			const node = buildNewsletterStatusRevokeNode(input)
			await handoff(() => port.sendNode(node) as unknown)
			return node
		},
		async publishChannelStatus(input: ChannelStatusPublishInput): Promise<BinaryNode> {
			assertStatusContentSendable(input)
			const node = buildChannelStatusPublishNode(input)
			await handoff(() => port.sendNode(node) as unknown)
			return node
		}
	}
}
