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
import { KernelError } from '../kernel/errors.js'
import type { ServiceEventMap } from './events-config.js'
import type { DomainService } from './host.js'
import { assertIqOk, attrOf, stanzaErrorOf } from './iq.js'
import { buildMessageProto, contentKindOf, parseMessageProto, type ContentInput } from './message-proto.js'
import { assertSendableMedia, generateMessageId } from './messages.js'
import type { NewsletterMetadata } from './newsletter.js'

// ---- guards -----------------------------------------------------------------

const fail = (code: string, message: string, context?: Record<string, unknown>): never => {
	throw new KernelError(`newsletter-status/${code}`, message, context)
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === 'object' && value !== null && !Array.isArray(value)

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
	if (typeof value !== 'string' || value.length === 0 || /\s/.test(value)) {
		fail('invalid-input', `${what} must be a non-empty string`, { what })
	}

	return value as string
}

const reqNewsletterJid = (value: unknown): string => {
	const jid = reqString(value, 'newsletter jid')
	if (classifyAddress(jid) !== 'newsletter') {
		fail('invalid-jid', `a newsletter status target must be a newsletter address, got "${jid}"`, { jid })
	}

	return jid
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
	const jid = reqNewsletterJid(record['jid'])
	if (record['content'] === undefined) {
		fail('invalid-input', 'a newsletter status needs content')
	}

	const protoBytes = buildMessageProto(record['content'] as ContentInput)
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
	const jid = reqNewsletterJid(record['jid'])
	const serverId = reqString(record['serverId'], 'newsletter status serverId')
	const reaction = record['reaction'] !== undefined ? reqString(record['reaction'], 'newsletter status reaction') : undefined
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
	const jid = reqNewsletterJid(record['jid'])
	const serverId = reqString(record['serverId'], 'newsletter status serverId')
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
	const jid = reqNewsletterJid(record['jid'])
	const id = reqString(record['id'], 'channel status id')
	if (record['content'] === undefined) {
		fail('invalid-input', 'a channel status needs content')
	}

	const type = record['type'] !== undefined ? reqString(record['type'], 'channel status type') : 'text'
	const protoBytes = buildMessageProto(record['content'] as ContentInput)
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
	if (!isRecord(node) || (node as { tag?: unknown }).tag !== 'status') {
		fail('invalid-status-node', 'a channel status must arrive as a top-level <status> stanza')
	}

	const statusNode = node as unknown as BinaryNode
	const attrs = isRecord(statusNode.attrs) ? statusNode.attrs : {}
	const channelJid = typeof attrs['from'] === 'string' ? (attrs['from'] as string) : undefined
	if (channelJid === undefined || classifyAddress(channelJid) !== 'newsletter') {
		return fail('invalid-status-node', 'a channel status stanza must be addressed from a newsletter channel', {})
	}

	// HB-1018 addendum 16: a whitespace-bearing id/server_id is
	// absent, the ack-parser rule — a blank server_id must not
	// shadow a valid id, and blank alone is still refused.
	const nonBlankId = (value: unknown): string | undefined =>
		typeof value === 'string' && value.length > 0 && !/\s/.test(value) ? value : undefined
	const id = nonBlankId(attrs['server_id']) ?? nonBlankId(attrs['id'])
	if (id === undefined) {
		return fail('invalid-status-node', 'a channel status stanza carries neither an id nor a server_id')
	}

	const children = Array.isArray(statusNode.content) ? statusNode.content : []
	const plain = children.find(
		(child) => child !== null && typeof child === 'object' && (child as BinaryNode).tag === 'plaintext' && (child as BinaryNode).content instanceof Uint8Array
	) as BinaryNode | undefined
	if (plain === undefined) {
		return fail('invalid-status-node', 'a channel status stanza carries no <plaintext> message payload')
	}

	const parsed = parseMessageProto(plain.content as Uint8Array).content
	const tAttr = typeof attrs['t'] === 'string' ? Number(attrs['t']) : Number.NaN
	return {
		id,
		channelJid,
		...(nonBlankId(attrs['type']) !== undefined ? { type: nonBlankId(attrs['type']) as string } : {}),
		...(Number.isFinite(tAttr) && tAttr > 0 ? { messageTimestamp: Math.trunc(tAttr) * 1000 } : {}),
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
	if (!node || typeof node !== 'object' || (node as BinaryNode).tag !== 'status') {
		return undefined
	}

	const stanza = node as BinaryNode
	const from = attrOf(stanza, 'from')
	const id = attrOf(stanza, 'id')
	if (!from || !id) {
		return undefined
	}

	const attrs: Record<string, string> = { class: 'status', id, to: from }
	const type = attrOf(stanza, 'type')
	if (type) {
		attrs['type'] = type
	}

	const participant = attrOf(stanza, 'participant')
	if (participant) {
		attrs['participant'] = participant
	}

	const recipient = attrOf(stanza, 'recipient')
	if (recipient) {
		attrs['recipient'] = recipient
	}

	return { tag: 'ack', attrs }
}

/**
 * Receive-side wiring for channel statuses (D-1704-C): subscribes to
 * top-level <status> stanzas on the session port, decodes channel
 * statuses through parseChannelStatusNode and emits them as
 * 'newsletter.channel-status', and acks every <status> stanza that is
 * not a decodable channel status. Owns exactly one port subscription;
 * dispose() releases it. Peer data never breaks the receive loop: a
 * malformed stanza degrades to the ack path, and a failed ack send is
 * a missed redelivery guard, never a crash.
 */
export class ChannelStatusReceiver implements DomainService {
	readonly name = 'newsletter-status'
	private unsubscribe: (() => void) | undefined

	constructor(
		private readonly port: SessionPort,
		private readonly bus?: TypedBus<ChannelStatusEventMap>
	) {
		// HB-821: refuse a missing port at construction with a
		// structured error instead of letting start() throw a raw
		// TypeError (mirrors the guarded makeNewsletterStatusSender
		// in this same module).
		if (!port || typeof port !== 'object' || typeof port.onNode !== 'function') {
			fail('invalid-port', 'ChannelStatusReceiver requires a session port with onNode')
		}
	}

	start(): void {
		if (this.unsubscribe) {
			return
		}

		this.unsubscribe = this.port.onNode('status', (node) => {
			try {
				this.handleStatusNode(node)
			} catch {
				// Peer data must never break the receive loop.
			}
		})
	}

	dispose(): void {
		this.unsubscribe?.()
		this.unsubscribe = undefined
	}

	private handleStatusNode(node: BinaryNode): void {
		let received: ChannelStatusReceived | undefined
		try {
			received = parseChannelStatusNode(node)
		} catch {
			received = undefined
		}

		if (received !== undefined) {
			this.bus?.emit('newsletter.channel-status', { status: received })
			return
		}

		const ack = buildChannelStatusAckNode(node)
		if (ack !== undefined) {
			try {
				this.port.sendNode(ack)
			} catch {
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
		if (!port || typeof port !== 'object' || typeof port.sendNode !== 'function') {
			fail('invalid-port', 'ChannelStatusService requires a session port with sendNode')
		}

		if (typeof fetchMetadata !== 'function') {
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
		const jid = reqNewsletterJid(record['jid'])
		if (record['content'] === undefined) {
			fail('invalid-input', 'a channel status needs content')
		}

		const content = record['content'] as ContentInput
		const kind = contentKindOf(content)
		let type: string
		if (record['type'] !== undefined) {
			type = reqString(record['type'], 'channel status type')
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

		const metadata = await this.fetchMetadata(jid)
		// HB-1004 add. 25: read viewerRole exactly once — the typeof
		// check and the assignment used to read it separately, so a
		// getter returning 'GUEST' at the check and 'OWNER' at the
		// assignment walked straight through the fail-closed admin
		// gate below.
		const viewerRole = metadata && typeof metadata === 'object' ? metadata.viewerRole : undefined
		const role = typeof viewerRole === 'string' ? viewerRole : undefined
		if (role !== 'OWNER' && role !== 'ADMIN') {
			fail('not-admin', 'only the channel owner or an admin may post a channel status', { role: role ?? null })
		}

		const id = generateMessageId()
		const node = buildChannelStatusPublishNode({ jid, id, content, type })
		this.port.sendNode(node)
		return { id, jid, type }
	}

	/** Post a plain-text status to a channel the caller owns or administers. */
	async postTextStatus(jid: string, text: string): Promise<ChannelStatusPostResult> {
		// HB-1018 addendum 16: whitespace-only text posted as a
		// false success; it is empty, like '' already was.
		if (typeof text !== 'string' || text.trim().length === 0) {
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
	if (!isRecord(node) || typeof (node as { tag?: unknown }).tag !== 'string') {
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

	const attrs = isRecord(ackNode.attrs) ? ackNode.attrs : {}
	// HB-1018 addendum 9: a whitespace-bearing ack id/server_id
	// names no message — the length-only read surfaced ' ' as the
	// ack identity. It counts as absent, like the empty string,
	// so an ack carrying nothing else is still refused below.
	const nonBlankAttr = (value: unknown): string | undefined =>
		typeof value === 'string' && value.length > 0 && !/\s/.test(value) ? value : undefined
	const id = nonBlankAttr(attrs['id'])
	const serverId = nonBlankAttr(attrs['server_id'])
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
	/** Build the local status node and hand it to the port. Returns the node that was sent. */
	sendStatus(input: NewsletterStatusInput): BinaryNode
	/** Build a status reaction node, send it through the port query path (the recorded reaction pattern), validate the reply and parse its ack. */
	reactToStatus(input: NewsletterStatusReactionInput): Promise<NewsletterStatusAck>
	/** Build the local revoke node and hand it to the port. Returns the node that was sent. */
	revokeStatus(input: NewsletterStatusRevokeInput): BinaryNode
	/** Build the recorded channel-status publish stanza (D-1704-C addendum 1) and hand it to the port. Returns the node that was sent. */
	publishChannelStatus(input: ChannelStatusPublishInput): BinaryNode
}

/**
 * Create a newsletter status sender bound to one session port. The
 * sender holds no state of its own beyond the port; create one per
 * session. Status and revoke sends are fire-and-forget handoffs on
 * sendNode (their wire ack shape is unrecorded); the reaction send
 * follows the recorded pattern end to end — port.query, the shared
 * reply validation, then the ack parser.
 */
/**
 * HB-973 addendum 3: the factory sends below encode content
 * without passing through send(), so they run the same keyless
 * non-plaintext media gate before building or sending anything.
 * A missing content value stays the builder's own verdict.
 */
const assertStatusContentSendable = (input: unknown): void => {
	if (isRecord(input) && input['content'] !== undefined) {
		assertSendableMedia(input['content'] as ContentInput)
	}
}

export const makeNewsletterStatusSender = (port: SessionPort): NewsletterStatusSender => {
	if (!port || typeof port !== 'object' || typeof port.sendNode !== 'function' || typeof port.query !== 'function') {
		fail('invalid-port', 'makeNewsletterStatusSender requires a session port with sendNode and query')
	}

	return {
		sendStatus(input: NewsletterStatusInput): BinaryNode {
			assertStatusContentSendable(input)
			const node = buildNewsletterStatusNode(input)
			port.sendNode(node)
			return node
		},
		async reactToStatus(input: NewsletterStatusReactionInput): Promise<NewsletterStatusAck> {
			const node = buildNewsletterStatusReactionNode(input)
			const result = await port.query(node)
			assertIqOk(result, 'newsletter-status:reaction')
			return parseNewsletterStatusAck(result)
		},
		revokeStatus(input: NewsletterStatusRevokeInput): BinaryNode {
			const node = buildNewsletterStatusRevokeNode(input)
			port.sendNode(node)
			return node
		},
		publishChannelStatus(input: ChannelStatusPublishInput): BinaryNode {
			assertStatusContentSendable(input)
			const node = buildChannelStatusPublishNode(input)
			port.sendNode(node)
			return node
		}
	}
}
