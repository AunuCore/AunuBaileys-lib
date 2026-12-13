// Call domain service plus the AntiTeleGuard.
//
// rejectCall follows the recorded call stanza fact: a <call> stanza
// addressed to the caller carrying a <reject> child with call-id,
// call-creator and count="0", sent from the session's own identity.
//
// The enriched transition parse (parseCallEvents), the call ACK and
// the call-link creation below follow the call facts recorded from
// the reference implementation this tree keeps parity with: status
// normalisation (offer_notice is an offer, a terminate carrying
// reason="timeout" is a timeout, any other child tag is a ringing
// update), the caller/callerPn/date/offline fields of the stanza and
// its first-class child, relay latency carried on the relaylatency
// child, group offers marked by type="group" or a group-jid, an ACK
// (class "call") answering every processed stanza, and link creation
// as a <call to="@call"> stanza carrying one <link_create> child
// whose answer carries the token the call URL prefixes complete.
//
// AntiTeleGuard is an original design for this layer: it subscribes to
// incoming <call> stanzas, and for every well-formed <offer> it sends
// the reject stanza. An optional auto-reply text is sent at most once
// per caller per cooldown window (a BoundedMap of last-reply
// timestamps, cap 1000); inside the window the call is still rejected
// but no second reply goes out. Malformed offers (no call-id, no
// caller) are ignored — there is nothing addressable to reject.

import type { TypedBus } from '../bus/bus.js'
import type { SessionPort } from '../client/client.js'
import type { BinaryNode } from '../kernel/codec/node.js'
import { KernelError } from '../kernel/errors.js'
import { adoptThenable } from '../kernel/thenable.js'
import { BoundedMap } from '../store/bounded-map.js'
import type { ServiceEventMap } from './events-config.js'
import type { DomainService } from './host.js'
import { assertIqOk, attrOf, childOf, childrenOf, isCleanIdentifier } from './iq.js'

export interface CallRejectedEvent {
	from: string
	callId: string
	video: boolean
	replied: boolean
}

export type CallEventMap = {
	'call.rejected': CallRejectedEvent
}

// ---- enriched call transition parse ------------------------------------------------

/** The normalised status of one call transition child (recorded set). */
export type CallStatus = 'offer' | 'ringing' | 'preaccept' | 'transport' | 'relaylatency' | 'timeout' | 'reject' | 'accept' | 'terminate'

/**
 * One parsed call transition, in the recorded event shape: the
 * stanza sender is the chat, the child names the call and its
 * normalised status, and the offer-only facts (video, group) ride
 * the offer — later transitions of the same call inherit them from
 * the tracked offer, exactly like the recorded offer cache did.
 */
export interface CallEvent {
	/** The stanza sender: the chat this call belongs to. */
	chatId: string
	/** The child-level sender ('from', else 'call-creator'), falling back to the stanza sender. */
	from: string
	callerPn?: string
	isGroup?: boolean
	groupJid?: string
	/** The call id (the child's 'call-id'). */
	id: string
	/** Stanza time ('t', seconds) as a Date; absent when the stanza carries no usable 't'. */
	date?: Date
	isVideo?: boolean
	status: CallStatus
	/** True when the stanza arrived with an 'offline' attribute. */
	offline: boolean
	/** Relay latency in ms, on relaylatency transitions only. */
	latencyMs?: number
}

/**
 * The recorded status normalisation for one transition child:
 * 'offer' and 'offer_notice' are offers; a 'terminate' carrying
 * reason="timeout" is a timeout; the named signalling children pass
 * through; every other tag is a ringing update.
 */
export const callStatusFromNode = (child: BinaryNode): CallStatus => {
	switch (child.tag) {
		case 'offer':
		case 'offer_notice':
			return 'offer'
		case 'terminate':
			return attrOf(child, 'reason') === 'timeout' ? 'timeout' : 'terminate'
		case 'preaccept':
			return 'preaccept'
		case 'transport':
			return 'transport'
		case 'relaylatency':
			return 'relaylatency'
		case 'reject':
			return 'reject'
		case 'accept':
			return 'accept'
		default:
			return 'ringing'
	}
}

/**
 * Parse one inbound <call> stanza into its recorded call events:
 * one event per child carrying a 'call-id'. Peer data never throws
 * here — a malformed stanza simply yields no events.
 */
export const parseCallEvents = (node: unknown): CallEvent[] => {
	if (!node || typeof node !== 'object' || (node as BinaryNode).tag !== 'call') {
		return []
	}

	const stanza = node as BinaryNode
	const chatId = attrOf(stanza, 'from')
	if (!chatId) {
		return []
	}

	const offline = !!attrOf(stanza, 'offline')
	const tRaw = attrOf(stanza, 't')
	const tSeconds = tRaw !== undefined ? Number(tRaw) : Number.NaN
	const date = Number.isFinite(tSeconds) ? new Date(tSeconds * 1000) : undefined

	const events: CallEvent[] = []
	for (const child of childrenOf(stanza)) {
		const callId = attrOf(child, 'call-id')
		if (!callId) {
			continue
		}

		const status = callStatusFromNode(child)
		const event: CallEvent = {
			chatId,
			from: attrOf(child, 'from') ?? attrOf(child, 'call-creator') ?? chatId,
			id: callId,
			...(date ? { date } : {}),
			status,
			offline
		}

		const callerPn = attrOf(child, 'caller_pn')
		if (callerPn) {
			event.callerPn = callerPn
		}

		if (status === 'relaylatency') {
			// The recorded latency attribute spellings, in order.
			const raw = attrOf(child, 'latency') ?? attrOf(child, 'latency_ms') ?? attrOf(child, 'latency-ms')
			if (raw !== undefined) {
				const latencyMs = Number(raw)
				if (Number.isFinite(latencyMs)) {
					event.latencyMs = latencyMs
				}
			}
		}

		if (status === 'offer') {
			if (childrenOf(child).some((entry) => entry.tag === 'video')) {
				event.isVideo = true
			}

			const groupJid = attrOf(child, 'group-jid')
			if (attrOf(child, 'type') === 'group' || groupJid !== undefined) {
				event.isGroup = true
			}

			if (groupJid !== undefined) {
				event.groupJid = groupJid
			}
		}

		events.push(event)
	}

	return events
}

// ---- call ACK -----------------------------------------------------------------------

/**
 * Build the ACK answering one processed <call> stanza, following the
 * tree's recorded ack shape (the notification ack pattern with the
 * stanza's own class): <ack class="call" id to>, echoing the
 * stanza's type/participant/recipient when present. A stanza
 * without a sender or an id cannot be acked and yields undefined.
 */
export const buildCallAckNode = (node: unknown): BinaryNode | undefined => {
	if (!node || typeof node !== 'object' || (node as BinaryNode).tag !== 'call') {
		return undefined
	}

	const stanza = node as BinaryNode
	const from = attrOf(stanza, 'from')
	const id = attrOf(stanza, 'id')
	// HB-1018 addendum 30: a whitespace/C0/DEL-bearing identifier
	// names no stanza — the length-only guard acked id ' ' to ' '
	// and echoed control-bearing fields verbatim.
	if (!isCleanIdentifier(from) || !isCleanIdentifier(id)) {
		return undefined
	}

	const attrs: Record<string, string> = { class: 'call', id, to: from }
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

// ---- call links -----------------------------------------------------------------------

/** Recorded URL prefix completing an audio call-link token. */
export const CALL_LINK_AUDIO_PREFIX = 'https://call.whatsapp.com/voice/'
/** Recorded URL prefix completing a video call-link token. */
export const CALL_LINK_VIDEO_PREFIX = 'https://call.whatsapp.com/video/'

export type CallLinkKind = 'audio' | 'video'

const reqCallLinkKind = (kind: unknown): CallLinkKind => {
	if (kind !== 'audio' && kind !== 'video') {
		throw new KernelError('service/invalid-request', 'call link kind must be "audio" or "video"', { kind: String(kind) })
	}

	return kind as CallLinkKind
}

const reqCallLinkToken = (token: unknown): string => {
	if (typeof token !== 'string' || token.length === 0 || /[\s/]/.test(token as string)) {
		throw new KernelError('service/invalid-request', 'call link token must be a non-empty string without whitespace or slashes', {})
	}

	return token as string
}

/** Assemble the full call URL for a link token of the given kind. */
export const buildCallLinkUrl = (kind: CallLinkKind, token: string): string => {
	const checkedKind = reqCallLinkKind(kind)
	const checkedToken = reqCallLinkToken(token)
	return `${checkedKind === 'video' ? CALL_LINK_VIDEO_PREFIX : CALL_LINK_AUDIO_PREFIX}${checkedToken}`
}

/** Parse a call URL back into its kind and token; undefined when the URL is not a call link. */
export const parseCallLink = (url: unknown): { kind: CallLinkKind; token: string } | undefined => {
	if (typeof url !== 'string') {
		return undefined
	}

	for (const [prefix, kind] of [
		[CALL_LINK_VIDEO_PREFIX, 'video'],
		[CALL_LINK_AUDIO_PREFIX, 'audio']
	] as const) {
		if ((url as string).startsWith(prefix)) {
			const token = (url as string).slice(prefix.length)
			if (token.length === 0 || /[\s/]/.test(token)) {
				return undefined
			}

			return { kind, token }
		}
	}

	return undefined
}

/**
 * Build the recorded link-creation stanza: a <call> addressed to
 * the call service carrying one <link_create media> child; an event
 * start time rides a nested <event start_time> child. The facade
 * fills the stanza id, as with every query in this layer.
 */
export const buildCallLinkNode = (kind: CallLinkKind, eventStartTime?: number): BinaryNode => {
	const checkedKind = reqCallLinkKind(kind)
	let startTime: number | undefined
	if (eventStartTime !== undefined) {
		if (typeof eventStartTime !== 'number' || !Number.isFinite(eventStartTime) || eventStartTime <= 0) {
			throw new KernelError('service/invalid-request', 'call link event startTime must be a positive finite number', {
				startTime: String(eventStartTime)
			})
		}

		startTime = Math.trunc(eventStartTime)
	}

	return {
		tag: 'call',
		attrs: { to: '@call' },
		content: [
			{
				tag: 'link_create',
				attrs: { media: checkedKind },
				...(startTime !== undefined
					? { content: [{ tag: 'event', attrs: { start_time: String(startTime) } }] }
					: {})
			}
		]
	}
}

export class CallsService implements DomainService {
	readonly name = 'calls'
	private unsubscribe: (() => void) | undefined

	constructor(
		private readonly port: SessionPort,
		private readonly bus?: TypedBus<ServiceEventMap>
	) {}

	start(): void {
		if (this.unsubscribe) {
			return
		}

		this.unsubscribe = this.port.onNode('call', (node) => {
			try {
				this.handleCallNode(node)
			} catch {
				// Peer data must never break the receive loop.
			}
		})
	}

	dispose(): void {
		this.unsubscribe?.()
		this.unsubscribe = undefined
	}

	/**
	 * Surface one inbound <call> stanza as the generic 'call' event:
	 * each child element (offer, accept, reject, terminate, ...) is one
	 * call-state transition carrying its recorded call-id and its
	 * normalised status. Children without a call-id, and stanzas
	 * without a caller, are not events. The stanza is acked either
	 * way (finally): an unacknowledged stanza is redelivered.
	 */
	private handleCallNode(node: BinaryNode): void {
		try {
			if (!this.bus) {
				return
			}

			const from = attrOf(node, 'from')
			if (!from) {
				return
			}

			for (const child of childrenOf(node)) {
				const callId = attrOf(child, 'call-id')
				if (!callId) {
					continue
				}

				const video = childrenOf(child).some((entry) => entry.tag === 'video')
				this.bus.emit('call', { from, callId, ...(video ? { video: true } : {}), status: callStatusFromNode(child) })
			}
		} finally {
			this.sendAck(node)
		}
	}

	/** Answer one processed <call> stanza with its ACK; a failed ack is a missed redelivery guard, never a crash. */
	private sendAck(node: BinaryNode): void {
		const ack = buildCallAckNode(node)
		if (!ack) {
			return
		}

		try {
			this.port.sendNode(ack)
		} catch {
			// The receive loop must survive a broken send path.
		}
	}

	/** Build the reject stanza for a call offer. */
	buildRejectNode(fromJid: string, callId: string): BinaryNode {
		const meId = this.port.creds()?.me?.id
		if (!meId) {
			throw new KernelError('service/not-authenticated', 'cannot reject a call before the session identity is known', {})
		}

		return {
			tag: 'call',
			attrs: { from: meId, to: fromJid },
			content: [
				{
					tag: 'reject',
					attrs: { 'call-id': callId, 'call-creator': fromJid, count: '0' }
				}
			]
		}
	}

	async rejectCall(fromJid: string, callId: string): Promise<void> {
		const result = await adoptThenable(this.port.query(this.buildRejectNode(fromJid, callId)))
		// The outgoing reject is a <call> stanza, but its response is
		// held to the same shape standard as the sibling services: a
		// missing response or a non-iq node is a structured failure,
		// never a delivered rejection (HB-520 facet). assertIqOk then
		// applies the shared error-stanza validation to the iq reply.
		if (!result || typeof result !== 'object' || result.tag !== 'iq') {
			throw new KernelError('service/invalid-response', 'call rejection received no usable iq response', { callId })
		}

		assertIqOk(result, 'calls:reject')
		this.bus?.emit('call', { from: fromJid, callId, status: 'reject' })
	}

	/**
	 * Create a call link of the given kind: send the recorded
	 * link_create stanza through the port query and read the token
	 * off the answering <link_create> child. An event link carries
	 * its start time (epoch seconds, the protocol's event-time
	 * convention) on the nested <event> child. The result pairs the
	 * token with the URL the recorded prefix completes for it.
	 */
	async createCallLink(kind: CallLinkKind, options: { eventStartTime?: number; timeoutMs?: number } = {}): Promise<{ token: string; url: string }> {
		if (!options || typeof options !== 'object') {
			throw new KernelError('service/invalid-request', 'createCallLink options must be an object when supplied', {})
		}

		const node = buildCallLinkNode(kind, options.eventStartTime)
		const result = await adoptThenable(this.port.query(node, options.timeoutMs))
		if (!result || typeof result !== 'object') {
			throw new KernelError('service/invalid-response', 'call link creation received no usable response', {})
		}

		if ((result as BinaryNode).tag === 'iq') {
			assertIqOk(result as BinaryNode, 'calls:create-call-link')
		}

		const child = childOf(result as BinaryNode, 'link_create')
		const token = child ? attrOf(child, 'token') : undefined
		if (!token) {
			throw new KernelError('service/invalid-response', 'call link creation response carried no link_create token', {})
		}

		return { token, url: buildCallLinkUrl(kind, token) }
	}
}

export interface AntiTeleGuardOptions {
	enabled?: boolean
	rejectVideo?: boolean
	autoReplyText?: string
	cooldownMs?: number
	now?: () => number
	sendText?: (jid: string, text: string) => Promise<void>
}

const DEFAULT_COOLDOWN_MS = 60_000
const MAX_COOLDOWN_MS = 24 * 60 * 60 * 1000

export class AntiTeleGuard implements DomainService {
	readonly name = 'anti-tele-guard'
	private readonly calls: CallsService
	private readonly enabled: boolean
	private readonly rejectVideo: boolean
	private readonly autoReplyText: string | undefined
	private readonly cooldownMs: number
	private readonly now: () => number
	private readonly sendText: AntiTeleGuardOptions['sendText']
	private readonly lastReply = new BoundedMap<string, number>({ maxEntries: 1000 })
	private unsubscribe: (() => void) | undefined

	constructor(
		private readonly port: SessionPort,
		private readonly bus?: TypedBus<CallEventMap>,
		options: AntiTeleGuardOptions = {}
	) {
		this.calls = new CallsService(port)
		this.enabled = options.enabled ?? true
		this.rejectVideo = options.rejectVideo ?? true
		this.autoReplyText = options.autoReplyText
		this.cooldownMs =
			options.cooldownMs !== undefined && Number.isFinite(options.cooldownMs) && options.cooldownMs > 0
				? Math.min(MAX_COOLDOWN_MS, Math.trunc(options.cooldownMs))
				: DEFAULT_COOLDOWN_MS
		this.now = options.now ?? Date.now
		this.sendText = options.sendText
	}

	start(): void {
		if (this.unsubscribe) {
			return
		}

		this.unsubscribe = this.port.onNode('call', (node) => {
			void this.handleCallNode(node).catch(() => {
				// A failed reject must not escape into the receive loop;
				// the guard simply misses this one offer.
			})
		})
	}

	dispose(): void {
		this.unsubscribe?.()
		this.unsubscribe = undefined
		this.lastReply.clear()
	}

	/** Test-visible: how many callers are currently inside a cooldown window. */
	get trackedCallers(): number {
		return this.lastReply.size
	}

	private async handleCallNode(node: BinaryNode): Promise<void> {
		if (!this.enabled) {
			return
		}

		const offer = childrenOf(node).find((entry) => entry.tag === 'offer')
		if (!offer) {
			return
		}

		const callId = attrOf(offer, 'call-id')
		const from = attrOf(node, 'from') ?? attrOf(offer, 'from') ?? attrOf(offer, 'call-creator')
		if (!callId || !from) {
			return
		}

		const video = childOf(offer, 'video') !== undefined
		if (video && !this.rejectVideo) {
			return
		}

		await this.calls.rejectCall(from, callId)

		let replied = false
		if (this.autoReplyText && this.sendText) {
			const last = this.lastReply.get(from)
			const now = this.now()
			if (last === undefined || now - last >= this.cooldownMs) {
				this.lastReply.set(from, now)
				try {
					await this.sendText(from, this.autoReplyText)
					replied = true
				} catch {
					replied = false
				}
			}
		}

		this.bus?.emit('call.rejected', { from, callId, video, replied })
	}
}
