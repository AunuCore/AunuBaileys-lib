// Call domain service plus the AntiTeleGuard.
//
// rejectCall follows the recorded call stanza fact: a <call> stanza
// addressed to the caller carrying a <reject> child with call-id,
// call-creator and count="0", sent from the session's own identity.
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
import { BoundedMap } from '../store/bounded-map.js'
import type { ServiceEventMap } from './events-config.js'
import type { DomainService } from './host.js'
import { assertIqOk, attrOf, childOf, childrenOf } from './iq.js'

export interface CallRejectedEvent {
	from: string
	callId: string
	video: boolean
	replied: boolean
}

export type CallEventMap = {
	'call.rejected': CallRejectedEvent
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
	 * call-state transition carrying its recorded call-id. Children
	 * without a call-id, and stanzas without a caller, are not events.
	 */
	private handleCallNode(node: BinaryNode): void {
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
			this.bus.emit('call', { from, callId, ...(video ? { video: true } : {}), status: child.tag })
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
		const result = await this.port.query(this.buildRejectNode(fromJid, callId))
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
